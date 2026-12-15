import { ShardEngine, type ShardEngineOptions } from "../src/engine/shard-engine";
import type { Value } from "../src/engine/types";
import { MemoryWal } from "../src/engine/wal";
import { Executor } from "../src/sql/executor";
import { parse } from "../src/sql/parser";
import { InstrumentedStore, MemoryStore } from "../src/store/object-store";

/** A shard whose WAL and object store outlive engine instances, so tests can "restart" it. */
export class TestShard {
  raw = new MemoryStore();
  store = new InstrumentedStore(this.raw);
  wal = new MemoryWal();
  engine!: ShardEngine;
  db!: Executor;

  constructor(private opts: Partial<ShardEngineOptions> = {}) {}

  async open() {
    this.engine = new ShardEngine({ shardId: "s0", store: this.store, wal: this.wal, ...this.opts });
    await this.engine.open();
    this.db = new Executor(this.engine);
    return this;
  }

  /** Drop all in-memory state (memtable, caches) and reopen from WAL + object store. */
  restart() {
    return this.open();
  }

  q(sql: string, params: Value[] = []) {
    return this.db.execute(parse(sql), params);
  }

  async rows(sql: string, params: Value[] = []) {
    return (await this.q(sql, params)).rows;
  }
}
