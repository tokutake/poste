import type { Row } from "./types";

export interface WalEntry {
  seq: number;
  key: string;
  /** null is a delete (tombstone). */
  value: Row | null;
}

/**
 * Durable local log of the shard. In production this is the Durable Object's own
 * SQLite storage; writes are acknowledged once they are in the WAL.
 */
export interface Wal {
  append(entries: WalEntry[]): Promise<void>;
  readFrom(afterSeq: number): Promise<WalEntry[]>;
  truncateThrough(seq: number): Promise<void>;
  getMeta(key: string): Promise<string | null>;
  setMeta(key: string, value: string): Promise<void>;
}

/** In-memory WAL for tests. Survives an engine "restart" when the same instance is reused. */
export class MemoryWal implements Wal {
  entries: WalEntry[] = [];
  meta = new Map<string, string>();

  async append(entries: WalEntry[]) {
    this.entries.push(...entries.map((e) => structuredClone(e)));
  }
  async readFrom(afterSeq: number) {
    return this.entries.filter((e) => e.seq > afterSeq).map((e) => structuredClone(e));
  }
  async truncateThrough(seq: number) {
    this.entries = this.entries.filter((e) => e.seq > seq);
  }
  async getMeta(key: string) {
    return this.meta.get(key) ?? null;
  }
  async setMeta(key: string, value: string) {
    this.meta.set(key, value);
  }
}
