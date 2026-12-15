import { DurableObject } from "cloudflare:workers";
import { ShardEngine } from "./engine/shard-engine";
import type { Value } from "./engine/types";
import { DurableObjectWal } from "./do-wal";
import type { Env } from "./env";
import type { Statement } from "./sql/ast";
import { Executor, type QueryResult } from "./sql/executor";
import { SqlError } from "./sql/parser";
import { InstrumentedStore, type StoreStats } from "./store/object-store";
import { R2BindingStore } from "./store/r2-binding-store";
import { S3Store } from "./store/s3-store";

const IDLE_FLUSH_MS = 5_000;

export type ShardReply =
  | { ok: true; result: QueryResult; store: { gets: number; puts: number } }
  | { ok: false; code: string; message: string };

/** One shard: the single writer for its key range (step 1: the whole key space). */
export class ShardDO extends DurableObject<Env> {
  private engine!: ShardEngine;
  private executor!: Executor;
  private store: InstrumentedStore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new InstrumentedStore(
      env.STORAGE_BACKEND === "s3"
        ? new S3Store({
            endpoint: env.S3_ENDPOINT!,
            bucket: env.S3_BUCKET!,
            accessKeyId: env.S3_ACCESS_KEY_ID!,
            secretAccessKey: env.S3_SECRET_ACCESS_KEY!,
            region: env.S3_REGION,
          })
        : new R2BindingStore(env.BUCKET as never),
    );
    ctx.blockConcurrencyWhile(async () => {
      const shardId = (await ctx.storage.get<string>("shardId")) ?? "shard-0";
      await ctx.storage.put("shardId", shardId);
      this.engine = new ShardEngine({
        shardId,
        store: this.store,
        wal: new DurableObjectWal(ctx.storage.sql as never),
        prefix: env.OBJECT_PREFIX ?? "poste",
      });
      await this.engine.open();
      this.executor = new Executor(this.engine);
    });
  }

  async execute(stmt: Statement, params: Value[]): Promise<ShardReply> {
    const before = this.store.snapshot();
    try {
      const result = await this.executor.execute(stmt, params);
      await this.scheduleFlush();
      const after = this.store.snapshot();
      return {
        ok: true,
        result,
        // Requests made while this statement ran (approximate under concurrency).
        store: { gets: after.ops.get.count - before.ops.get.count, puts: after.ops.put.count - before.ops.put.count },
      };
    } catch (e) {
      if (e instanceof SqlError) return { ok: false, code: e.code, message: e.message };
      throw e;
    }
  }

  private async scheduleFlush() {
    if (!this.engine.hasUnflushed()) return;
    const due = this.engine.needsFlush() ? Date.now() : Date.now() + IDLE_FLUSH_MS;
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > due) await this.ctx.storage.setAlarm(due);
  }

  async alarm() {
    await this.engine.flush();
    await this.scheduleFlush();
  }

  async flush() {
    await this.engine.flush();
  }

  async compact() {
    await this.engine.compact();
  }

  stats(): { engine: ReturnType<ShardEngine["stats"]>; store: StoreStats } {
    return { engine: this.engine.stats(), store: this.store.snapshot() };
  }

  resetStats() {
    this.store.reset();
  }
}
