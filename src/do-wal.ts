import type { SqlStorage } from "@cloudflare/workers-types";
import type { Wal, WalEntry } from "./engine/wal";

/** WAL in the Durable Object's SQLite storage. Writes are durable before the DO replies. */
export class DurableObjectWal implements Wal {
  constructor(private sql: SqlStorage) {
    sql.exec("CREATE TABLE IF NOT EXISTS wal (seq INTEGER PRIMARY KEY, key TEXT NOT NULL, value TEXT)");
    sql.exec("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
  }

  async append(entries: WalEntry[]) {
    for (const e of entries) {
      this.sql.exec("INSERT INTO wal (seq, key, value) VALUES (?, ?, ?)", e.seq, e.key, e.value === null ? null : JSON.stringify(e.value));
    }
  }

  async readFrom(afterSeq: number) {
    return this.sql
      .exec<{ seq: number; key: string; value: string | null }>("SELECT seq, key, value FROM wal WHERE seq > ? ORDER BY seq", afterSeq)
      .toArray()
      .map((r) => ({ seq: r.seq, key: r.key, value: r.value === null ? null : JSON.parse(r.value) }));
  }

  async truncateThrough(seq: number) {
    this.sql.exec("DELETE FROM wal WHERE seq <= ?", seq);
  }

  async getMeta(key: string) {
    const rows = this.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = ?", key).toArray();
    return rows[0]?.v ?? null;
  }

  async setMeta(key: string, value: string) {
    this.sql.exec("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", key, value);
  }
}
