import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const adapterPath = resolve(repositoryRoot, "apps/api/src/cloudflare-storage-adapter.ts");
const wranglerRunnerPath = resolve(repositoryRoot, "scripts/run-wrangler.mjs");
const adapterMarker = "QINIU_S3_ACCESS_KEY_ID";
const wranglerRunnerMarker = "EdgeEver-Qiniu: drop R2 bindings";

const replaceOnce = (source, search, replacement, description) => {
  const first = source.indexOf(search);
  if (first === -1) {
    throw new Error(`Cannot apply EdgeEver Qiniu patch: ${description} not found.`);
  }
  if (source.indexOf(search, first + search.length) !== -1) {
    throw new Error(`Cannot apply EdgeEver Qiniu patch: ${description} matched more than once.`);
  }
  return `${source.slice(0, first)}${replacement}${source.slice(first + search.length)}`;
};

const patchCloudflareAdapter = () => {
  let source = readFileSync(adapterPath, "utf8");
  if (source.includes(adapterMarker)) {
    return false;
  }

  source = replaceOnce(
    source,
    '} from "./storage-contract";\n',
    '} from "./storage-contract";\nimport { createWorkerS3BlobStore } from "./worker-s3-blob-store";\n',
    "the storage contract import",
  );
  source = replaceOnce(
    source,
    `export type CloudflareStorageBindings = {
  DB: DatabaseAdapter;
  RESOURCES: BlobStoreAdapter;
};`,
    `export type CloudflareStorageBindings = {
  DB: DatabaseAdapter;
  RESOURCES?: BlobStoreAdapter;
  /** S3-compatible object storage used when no native R2 binding is present. */
  QINIU_S3_ENDPOINT?: string;
  QINIU_S3_REGION?: string;
  QINIU_S3_BUCKET?: string;
  QINIU_S3_ACCESS_KEY_ID?: string;
  QINIU_S3_SECRET_ACCESS_KEY?: string;
  QINIU_S3_FORCE_PATH_STYLE?: string;
  QINIU_S3_OBJECT_PREFIX?: string;
};`,
    "CloudflareStorageBindings",
  );
  source = replaceOnce(
    source,
    `export const createCloudflareStorageAdapter = (
  bindings: CloudflareStorageBindings,
): StorageAdapter => ({
  db: bindings.DB,
  resources: bindings.RESOURCES,
  diagnostics: {
    database: "d1",
    resources: "r2",
    migrationTable: "d1_migrations",
  },
});`,
    `const envString = (value: string | undefined) => value?.trim() || undefined;

const resolveResources = (bindings: CloudflareStorageBindings) => {
  if (bindings.RESOURCES) {
    return { adapter: bindings.RESOURCES, kind: "r2" as const };
  }

  const accessKeyId = envString(bindings.QINIU_S3_ACCESS_KEY_ID);
  const secretAccessKey = envString(bindings.QINIU_S3_SECRET_ACCESS_KEY);
  if (!accessKeyId || !secretAccessKey) {
    return { adapter: undefined, kind: "s3" as const };
  }

  return {
    adapter: createWorkerS3BlobStore({
      endpoint: envString(bindings.QINIU_S3_ENDPOINT) ?? "https://s3.cn-south-1.qiniucs.com",
      region: envString(bindings.QINIU_S3_REGION) ?? "cn-south-1",
      bucket: envString(bindings.QINIU_S3_BUCKET) ?? "edgeever-resources",
      accessKeyId,
      secretAccessKey,
      forcePathStyle: (envString(bindings.QINIU_S3_FORCE_PATH_STYLE) ?? "true").toLowerCase() !== "false",
      objectPrefix: envString(bindings.QINIU_S3_OBJECT_PREFIX) ?? "",
    }),
    kind: "s3" as const,
  };
};

export const createCloudflareStorageAdapter = (
  bindings: CloudflareStorageBindings,
): StorageAdapter => {
  const resources = resolveResources(bindings);
  return {
    db: bindings.DB,
    resources: resources.adapter as BlobStoreAdapter,
    diagnostics: {
      database: "d1",
      resources: resources.kind,
      migrationTable: "d1_migrations",
    },
  };
};`,
    "createCloudflareStorageAdapter",
  );

  writeFileSync(adapterPath, source);
  return true;
};

const patchWranglerRunner = () => {
  let source = readFileSync(wranglerRunnerPath, "utf8");
  const marker = `// ${wranglerRunnerMarker}`;
  if (source.includes(marker)) {
    return false;
  }

  source = replaceOnce(
    source,
    "const settings = parseToml(config);\nsettings.vars =",
    `const settings = parseToml(config);
${marker} so this deployment uses Qiniu S3 instead of R2.
// Keep the repository wrangler.toml unchanged for upstream SHA-256 validation.
const stripR2Bindings = (target) => {
  if (!target || typeof target !== "object") return;
  delete target.r2_buckets;
  delete target.r2_bucket;
};
stripR2Bindings(settings);
for (const environment of Object.values(settings.env ?? {})) {
  stripR2Bindings(environment);
}
settings.vars =`,
    "the generated Wrangler settings block",
  );

  writeFileSync(wranglerRunnerPath, source);
  return true;
};

const adapterChanged = patchCloudflareAdapter();
const wranglerRunnerChanged = patchWranglerRunner();

if (!adapterChanged && !wranglerRunnerChanged) {
  console.log("[edgeever-qiniu] patch already applied");
} else {
  console.log(
    `[edgeever-qiniu] applied runtime patch (adapter=${adapterChanged ? "updated" : "unchanged"}, wrangler=${wranglerRunnerChanged ? "updated" : "unchanged"})`,
  );
}
