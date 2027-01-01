# Step 1: single shard

Goal from the plan: one table, reads and writes through a Worker and one shard DO, data stored
in object storage. Measure object-storage request counts and latency.

## What is built

- **Worker** (`src/index.ts`): `POST /query {sql, params}` over HTTP. Parses SQL and sends the
  statement to the one shard DO by RPC. No Postgres wire protocol yet.
- **Shard DO** (`src/shard-do.ts`): the single writer. Writes are acknowledged once they are in
  the WAL (the DO's SQLite storage). An alarm flushes the memtable to object storage when it
  reaches 2,000 entries or 1 MiB, or 5 s after the last write.
- **Engine** (`src/engine/shard-engine.ts`): a two-level LSM.
  - Flush writes one immutable level-0 segment, then publishes manifest `N+1` with
    `If-None-Match: *`. That conditional create is the durable step and also fences a second
    writer: a DO that loses the race stops accepting writes.
  - On open, the shard reads its manifest and probes for `N+1` (a manifest published just before
    a crash), then replays WAL entries newer than the manifest.
  - Compaction runs when level 0 has more than 4 segments. It merges everything into
    non-overlapping level-1 segments of 4,000 entries, drops tombstones, then deletes the old
    segments.
  - Each segment has a bloom filter (10 bits per key) stored in the manifest, so lookups of
    absent keys and primary-key checks on insert usually cost no GET.
  - Decoded segments are kept in a 32 MiB LRU cache in the DO.
- **SQL** (`src/sql/`): `CREATE TABLE` / `DROP TABLE`, `INSERT` (multi-row), `SELECT` (WHERE,
  ORDER BY, LIMIT/OFFSET, `count(*)`), `UPDATE` (primary-key changes too), `DELETE`,
  `RETURNING`, `$n` parameters. Types: int, float, text, bool, uuid, timestamp, json.
  Primary keys of any of int/text/bool/uuid/timestamp, composite allowed; tables without one get
  a hidden row ID. WHERE that pins every key column becomes a point lookup; anything else scans.
  Each statement is atomic. `BEGIN` is rejected for now.

## Measurements

`npm run bench`, in-memory backend, 20,000 rows of about 200 bytes, 2,000 reads per row. Counts
are exact; latency needs a real backend (see below). Cost uses R2 list prices
($4.50 per million Class A, $0.36 per million Class B) and excludes DO and Worker charges.

| Workload | GET/op | PUT/op | Notes |
| --- | --- | --- | --- |
| Bulk insert, 100 rows per statement | 0 | 0.0014 | 14 PUTs for 10,000 rows |
| Single-row insert | 0 | 0.0017 | PK checks hit bloom filters, not storage |
| Open shard (cold start) | 2 total | 0 | Manifest + probe for the next one |
| Point read, cold cache | 0.0025 | 0 | One GET per segment, then cached |
| Point read, warm cache | 0 | 0 | |
| Point read, missing key | 0 | 0 | Bloom filters |
| Point read, 256 KiB cache | 1.0 | 0 | Segments (~900 KB) don't fit; every read is a GET |
| Full scan, cold | 6 total | 0 | One GET per segment |
| Random single-row update | 0 | 0.001 | |

What this says:

1. **Writes are cheap in requests.** Batching by flush makes PUTs roughly 1 per 700 rows. The
   write cost moves to DO storage (one WAL row per write), which this bench does not count.
2. **Reads are free while the working set fits the DO cache, and one GET each when it doesn't.**
   The 256 KiB run shows the cliff. Segments are cached whole, so a big segment is the unit of
   eviction. Block-level segments with a sparse index (fetched by range GET) would let a smaller
   cache hold the hot part. That only matters once a shard's data outgrows DO memory, which
   also argues for splitting by size.
3. **Write amplification comes from compaction.** 10,000 single-row inserts wrote 7.3 MB for
   about 2 MB of rows, because each compaction rewrites all of level 1. Fine at this size; it
   needs size-tiered or leveled compaction before shards grow large.

## Verified

- 20 tests (`npm test`): flush, restart recovery, crash between manifest publish and local
  bookkeeping, compaction, fencing of a second writer, a failed flush, writes during a flush,
  and the SQL surface.
- Under `wrangler dev` (workerd with local R2): create/insert/select/duplicate-key over HTTP,
  data survives a server restart (open costs 2 GETs), and the R2 binding rejects a second
  conditional create.
- **Real R2, through the Workers binding** (1 Jan 2027, `bench/r2-binding-probe.js`): a
  temporary Worker ran a SQLite Durable Object with `locationHint: "apac"` against a bucket
  with the APAC location hint, the same shape as the shard DO. Results:
  - Conditional create (`onlyIf: { etagDoesNotMatch: "*" }`): the first put succeeds, the
    second returns `null`, and the object keeps the first body.
  - Ten writers racing to create the same key: exactly one succeeds, the other nine get `null`,
    no errors. Manifest fencing holds on real R2.
  - Latency from the DO, in ms (20 samples each, so the max stands in for p99):

    | Operation | p50 | max |
    | --- | --- | --- |
    | Manifest-sized conditional PUT | 118 | 486 |
    | 256 KiB segment PUT | 184 | 550 |
    | 256 KiB segment GET | 56 | 1,281 |
    | GET of a missing key (10 samples) | 28 | 32 |

  What this means: a flush (one segment PUT, then the manifest PUT) takes roughly 0.3 s at the
  median and can approach 1 s, which is fine because writes are acknowledged from the WAL, not
  from R2. A cold-cache read pays about 56 ms for a segment GET, with occasional spikes past
  1 s, so keeping the working set in the DO cache matters.

## Not verified yet

- R2's S3 API path (`STORAGE_BACKEND=s3`) against real R2, and AWS S3 or MinIO. Cloudflare's
  R2 documentation lists `If-None-Match: *` as supported on PutObject; run
  `bench/conditional-put.ts` with `BACKEND=s3` before relying on any S3 target.
- Behaviour under concurrent load in a deployed DO (throughput ceiling of one shard).

## Known limits

- Integers are JavaScript numbers (exact to 2^53).
- No secondary indexes, joins, aggregates other than `count(*)`, or multi-statement transactions.
- The catalog lives in the shard. Step 2 moves it to the Controller, and planning moves to the
  Worker with it.
- Compaction deletes old segments at once. Shard split will share segments between shards, so
  it needs reference tracking first.
