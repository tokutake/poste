import { MemoryStore, type ObjectStore } from "../src/store/object-store";
import { S3Store } from "../src/store/s3-store";

/**
 * BACKEND=memory (default) counts requests exactly with no network.
 * BACKEND=s3 with S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY (and optional
 * S3_REGION) runs the same workload against R2's S3 API, AWS S3, MinIO, etc. to get real latency.
 */
export function backendFromEnv(): { store: ObjectStore; name: string } {
  if (process.env.BACKEND === "s3") {
    const need = ["S3_ENDPOINT", "S3_BUCKET", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY"];
    const missing = need.filter((k) => !process.env[k]);
    if (missing.length) throw new Error(`BACKEND=s3 needs ${missing.join(", ")}`);
    return {
      name: `s3 ${process.env.S3_ENDPOINT}`,
      store: new S3Store({
        endpoint: process.env.S3_ENDPOINT!,
        bucket: process.env.S3_BUCKET!,
        accessKeyId: process.env.S3_ACCESS_KEY_ID!,
        secretAccessKey: process.env.S3_SECRET_ACCESS_KEY!,
        region: process.env.S3_REGION,
      }),
    };
  }
  return { name: "memory", store: new MemoryStore() };
}
