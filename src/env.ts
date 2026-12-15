import type { DurableObjectNamespace, R2Bucket } from "@cloudflare/workers-types";
import type { ShardDO } from "./shard-do";

export interface Env {
  SHARD: DurableObjectNamespace<ShardDO>;
  /** "r2" (default, uses the BUCKET binding) or "s3" (any S3-compatible endpoint). */
  STORAGE_BACKEND?: "r2" | "s3";
  BUCKET?: R2Bucket;
  S3_ENDPOINT?: string;
  S3_BUCKET?: string;
  S3_REGION?: string;
  S3_ACCESS_KEY_ID?: string;
  S3_SECRET_ACCESS_KEY?: string;
  OBJECT_PREFIX?: string;
  /** If set, requests must send `Authorization: Bearer <token>`. */
  POSTE_TOKEN?: string;
}
