# Poste design (handover, Dec 12, 2026)

Poste is a PostgreSQL-compatible database whose SQL planning and execution run inside
Cloudflare Workers. Only storage is delegated to external services. The goals are instant
CPU scaling and low operating cost, with no vendor lock-in for storage.

- Compute: stateless Workers handle parsing, planning, and execution.
- Storage: any S3-compatible object store (R2, AWS S3, GCS via its S3 API, MinIO for self-hosting).
- Keys: primary keys may be of any type. UUID is an option, not a requirement.
- Transactions must work across shards.
- Sharding and shard merging are automatic.

## Architecture

- **Client**: PostgreSQL wire protocol, or HTTP as a fallback.
- **Worker** (stateless): parse SQL, plan, execute. Scales with requests.
- **Controller Durable Object**: the single source of truth for the routing table (key range
  to shard ID), with a version number. Workers cache it and refresh on stale-version errors.
- **Shard Durable Object**: one per key range. Holds the write-ahead log (WAL), in-memory
  index, and transaction intents. It is the single writer for its range.
- **Transaction Coordinator Durable Object**: one per transaction, or pooled. It records the
  commit decision durably.
- **Object storage**: immutable segments and manifests, accessed through the S3-compatible API.

A Durable Object is single-threaded, so each shard's write throughput has a ceiling.
Splitting is the way to raise it.

## Storage layout

- Writes append to the shard's WAL. Segments are immutable once written.
- Compaction merges segments into new ones in the background. Old segments are removed after
  no manifest references them.
- A manifest per shard lists its live segments. Publishing a new manifest is the durable step.
- Object storage has no partial in-place updates, so every change is a new object.
- Cost driver: the count of GET and PUT requests, not stored bytes. Batch writes, and cache
  hot pages in the Worker or in the shard DO.
- Conditional writes (such as `If-None-Match`) are needed for safe manifest publishing.
  Verify support for each target backend before relying on it.

## Sharding and auto-scaling

- Key space: the hash of the primary key, split into ranges. Each range is one shard.
- Split trigger (any of): write requests per window, CPU time or latency over threshold,
  stored size over threshold.
- Split steps: pick the split point, fence or drain writes, create the new shard, move segment
  references (not data copies), bump the routing-table version, then copy in the background
  if needed.
- Merge trigger: low load on two adjacent shards for a sustained period. It is the reverse of split.
- Anti-flapping: merge threshold well below split threshold, plus a cooldown period.
- Every split step must be idempotent so that it can resume after failure.

Limit: a single hot key cannot be split by range. Counters and similar hot spots need a
different design.

## Cross-shard transactions

Two-phase commit (2PC), with the coordinator Durable Object holding the commit decision.

1. Prepare: each participant shard writes an intent for its keys and takes locks.
2. Decide: once all participants have prepared, the coordinator durably records commit.
   This write is the transaction's commit point.
3. Commit: the coordinator tells each shard to turn its intent into a committed change.
4. Recovery: an alarm on the coordinator resolves transactions left in doubt. Undecided ones
   are aborted; decided ones are completed.

Open items: isolation level, deadlock handling (wound-wait or lock timeouts), and intents
that are in flight during a shard split.

## Keys and constraints

- Primary keys can be any type. Shard routing hashes the primary key bytes.
- Uniqueness of the primary key is enforced inside its shard.
- UUID v4 is the suggested default for generated keys. UUID v7 gives time order but
  concentrates writes on the newest range, so route by hash, not by the time part.
- Tables without a primary key get a hidden internal row ID.
- Uniqueness on non-primary-key columns is cross-shard: a separate index shard checked with
  2PC (strong), or eventual enforcement with later repair (weak).

## Open decisions

- [ ] Isolation level: snapshot isolation (with a timestamp oracle) or serializable.
- [ ] Strong or eventual uniqueness for non-primary-key constraints.
- [ ] Typical number of shards per transaction (2 to 3, or many).
- [ ] Postgres compatibility scope: wire protocol only, or HTTP as well; which catalog tables clients need.
- [ ] Storage backend for the first prototype (R2 or MinIO).
- [ ] Hot-key strategy for counters and similar.

## Next steps

1. Single shard: one table, reads and writes through a Worker and one shard DO, data stored
   in object storage. Measure object-storage request counts and latency.
2. Two shards: manual split, routing-table versioning, and stale-route retries.
3. Two-phase commit: a transfer-style test across two shards, including killing the
   coordinator mid-transaction.
4. Automatic split and merge: tune thresholds from the measurements in steps 1 to 3.
5. Non-primary-key uniqueness: decide once the cost and latency from steps 1 to 4 are known.

Each step should produce numbers that feed the open decisions.
