/**
 * Step 1 measurements: object-storage requests (and, against a real backend, latency) per
 * operation for one shard. Run: npm run bench   (or BACKEND=s3 ... npm run bench)
 */
import { ShardEngine } from "../src/engine/shard-engine";
import type { Value } from "../src/engine/types";
import { MemoryWal } from "../src/engine/wal";
import { Executor } from "../src/sql/executor";
import { parse } from "../src/sql/parser";
import { InstrumentedStore } from "../src/store/object-store";
import { backendFromEnv } from "./backend";

const ROWS = Number(process.env.ROWS ?? 20_000);
const READS = Number(process.env.READS ?? 2_000);
// R2 list prices per million requests (Class A: PUT/LIST, Class B: GET). Check current pricing.
const CLASS_A_PER_M = 4.5;
const CLASS_B_PER_M = 0.36;

const { store: raw, name } = backendFromEnv();
const store = new InstrumentedStore(raw, () => performance.now());
const wal = new MemoryWal();
const prefix = `bench-${Date.now()}`;

let engine = null as unknown as ShardEngine;
let db = null as unknown as Executor;
async function open(cacheBytes = 32 << 20) {
  engine = new ShardEngine({ shardId: "s0", store, wal, prefix, cacheBytes });
  await engine.open();
  db = new Executor(engine);
}
const q = (sql: string, params: Value[] = []) => db.execute(parse(sql), params);
const uuid = (i: number) => `00000000-0000-4000-8000-${i.toString(16).padStart(12, "0")}`;
const rand = (n: number) => Math.floor(Math.random() * n);

/** Flush the way the DO alarm does: whenever the memtable crosses its threshold. */
async function maybeFlush() {
  if (engine.needsFlush()) await engine.flush();
}

const results: Record<string, unknown>[] = [];
async function measure(label: string, ops: number, fn: () => Promise<void>) {
  store.reset();
  const t0 = performance.now();
  await fn();
  const ms = performance.now() - t0;
  const s = store.snapshot();
  const cost = (s.classA * CLASS_A_PER_M + s.classB * CLASS_B_PER_M) / 1e6;
  results.push({
    workload: label,
    ops,
    "GET/op": +(s.ops.get.count / ops).toFixed(4),
    "PUT/op": +(s.ops.put.count / ops).toFixed(4),
    GETs: s.ops.get.count,
    PUTs: s.ops.put.count,
    DELs: s.ops.delete.count,
    "MB written": +(s.ops.put.bytes / 1e6).toFixed(2),
    "GET p50/p99 ms": `${s.ops.get.p50Ms.toFixed(1)}/${s.ops.get.p99Ms.toFixed(1)}`,
    "PUT p50/p99 ms": `${s.ops.put.p50Ms.toFixed(1)}/${s.ops.put.p99Ms.toFixed(1)}`,
    "$ per 1M ops": +((cost / ops) * 1e6).toFixed(3),
    "wall ms/op": +(ms / ops).toFixed(3),
  });
}

await open();
await q("CREATE TABLE items (id uuid PRIMARY KEY, owner text, qty int, note text)");
const note = "x".repeat(100);

await measure("bulk insert, 100 rows/stmt", ROWS / 2, async () => {
  for (let i = 0; i < ROWS / 2; i += 100) {
    const params: Value[] = [];
    const tuples: string[] = [];
    for (let j = 0; j < 100; j++) {
      const n = params.length;
      tuples.push(`($${n + 1}, $${n + 2}, $${n + 3}, $${n + 4})`);
      params.push(uuid(i + j), `owner${(i + j) % 97}`, i + j, note);
    }
    await q(`INSERT INTO items VALUES ${tuples.join(", ")}`, params);
    await maybeFlush();
  }
});

await measure("single-row insert", ROWS / 2, async () => {
  for (let i = ROWS / 2; i < ROWS; i++) {
    await q("INSERT INTO items VALUES ($1, $2, $3, $4)", [uuid(i), `owner${i % 97}`, i, note]);
    await maybeFlush();
  }
});
await engine.flush();

await measure("open shard (cold start)", 1, () => open());

await measure("point read, cold cache", READS, async () => {
  for (let i = 0; i < READS; i++) await q("SELECT * FROM items WHERE id = $1", [uuid(rand(ROWS))]);
});
await measure("point read, warm cache", READS, async () => {
  for (let i = 0; i < READS; i++) await q("SELECT * FROM items WHERE id = $1", [uuid(rand(ROWS))]);
});
await measure("point read, missing key", READS, async () => {
  for (let i = 0; i < READS; i++) await q("SELECT * FROM items WHERE id = $1", [uuid(ROWS + rand(1e9))]);
});

await open(256 << 10); // 256 KiB cache: most segments don't fit
await measure("point read, 256 KiB cache", READS, async () => {
  for (let i = 0; i < READS; i++) await q("SELECT * FROM items WHERE id = $1", [uuid(rand(ROWS))]);
});

await open();
await measure("full scan, cold cache", 1, async () => {
  await q("SELECT count(*) FROM items WHERE qty > 10");
});

await measure("random single-row update", READS, async () => {
  for (let i = 0; i < READS; i++) {
    await q("UPDATE items SET qty = qty + 1 WHERE id = $1", [uuid(rand(ROWS))]);
    await maybeFlush();
  }
  await engine.flush();
});

console.log(`backend: ${name}, rows: ${ROWS}, reads: ${READS}`);
console.table(results);
console.log("engine:", engine.stats());
