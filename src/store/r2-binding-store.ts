import type { R2Bucket } from "@cloudflare/workers-types";
import type { ObjectStore, PutOptions } from "./object-store";

/** R2 through a Workers binding: no request signing, same request billing as the S3 API. */
export class R2BindingStore implements ObjectStore {
  constructor(private bucket: R2Bucket) {}

  async get(key: string) {
    const obj = await this.bucket.get(key);
    return obj ? new Uint8Array(await obj.arrayBuffer()) : null;
  }

  async put(key: string, body: Uint8Array, opts?: PutOptions) {
    const res = await this.bucket.put(
      key,
      body,
      opts?.ifNoneMatch ? { onlyIf: { etagDoesNotMatch: "*" } } : undefined,
    );
    // R2 returns null when an onlyIf precondition fails.
    return res !== null;
  }

  async delete(key: string) {
    await this.bucket.delete(key);
  }

  async list(prefix: string) {
    const keys: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.bucket.list({ prefix, cursor });
      keys.push(...page.objects.map((o) => o.key));
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    return keys.sort();
  }
}
