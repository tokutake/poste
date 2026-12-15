# Poste

A PostgreSQL-compatible database whose SQL planning and execution run in Cloudflare Workers,
with storage in any S3-compatible object store. See [docs/DESIGN.md](docs/DESIGN.md) for the
design and [docs/STEP1.md](docs/STEP1.md) for what is built so far and the measurements.

**Status:** step 1 of the plan (single shard) is built. Not production-ready.

## Layout

| Path | What |
| --- | --- |
| `src/index.ts` | Worker: HTTP API, parses SQL, forwards to the shard |
| `src/shard-do.ts` | Shard Durable Object: WAL in DO SQLite, flushes on an alarm |
| `src/engine/` | Storage engine: memtable, segments, manifest, bloom filters, compaction |
| `src/sql/` | Parser and executor for a small Postgres subset |
| `src/store/` | Object-store clients: S3 API (R2, S3, MinIO), R2 binding, in-memory, instrumented |
| `test/` | Engine and SQL tests (Node, `vitest`) |
| `bench/` | Request-count benchmark and the conditional-write check |

## Run

```bash
npm install
```

```bash
npm test
```

```bash
npm run bench
```

```bash
npm run dev
```

Then:

```bash
curl -s localhost:8787/query -H 'content-type: application/json' \
  -d '{"sql":"CREATE TABLE t (id uuid PRIMARY KEY, v text)"}'
```

```bash
curl -s localhost:8787/query -H 'content-type: application/json' \
  -d '{"sql":"INSERT INTO t VALUES ($1, $2)","params":["6f9619ff-8b86-d011-b42d-00cf4fc964ff","hi"]}'
```

`GET /stats` returns engine state and object-store request counters. `POST /admin/flush` forces
a flush. If the `POSTE_TOKEN` secret is set, requests need `Authorization: Bearer <token>`.

## Storage backends

- **R2 binding** (default): `STORAGE_BACKEND=r2` and the `BUCKET` binding in `wrangler.jsonc`.
- **Any S3 API**: `STORAGE_BACKEND=s3`, `S3_ENDPOINT`, `S3_BUCKET`, optional `S3_REGION`, and
  the secrets `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY`.

Before using a backend, confirm it honors `If-None-Match: *` (manifest fencing depends on it):

```bash
BACKEND=s3 S3_ENDPOINT=... S3_BUCKET=... S3_ACCESS_KEY_ID=... S3_SECRET_ACCESS_KEY=... npx tsx bench/conditional-put.ts
```

The same variables run `npm run bench` against that backend for real latency numbers.
