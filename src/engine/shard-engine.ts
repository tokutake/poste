import type { ObjectStore } from "../store/object-store";
import { Bloom } from "./bloom";
import type { Row } from "./types";
import type { Wal, WalEntry } from "./wal";

export interface ShardEngineOptions {
  shardId: string;
  store: ObjectStore;
  wal: Wal;
  /** Object-key prefix, so several deployments can share a bucket. */
  prefix?: string;
  /** Flush the memtable to a segment once it holds this many entries... */
  flushEntries?: number;
  /** ...or this many bytes (approximate, JSON size). */
  flushBytes?: number;
  /** Compact when there are more level-0 (flushed) segments than this. */
  maxL0Segments?: number;
  /** Target entries per level-1 segment produced by compaction. */
  l1SegmentEntries?: number;
  /** Bytes of decoded segments kept in memory. */
  cacheBytes?: number;
}

export interface SegmentMeta {
  key: string;
  level: 0 | 1;
  count: number;
  bytes: number;
  minKey: string;
  maxKey: string;
  bloom: string;
  bloomK: number;
}

export interface Manifest {
  version: number;
  shardId: string;
  /** Every WAL entry with seq <= walSeq is in a segment listed here. */
  walSeq: number;
  /** Level 0: oldest first, may overlap. */
  l0: SegmentMeta[];
  /** Level 1: sorted by minKey, never overlap. */
  l1: SegmentMeta[];
}

type Entry = [key: string, value: Row | null];

interface MemEntry {
  value: Row | null;
  seq: number;
}

export class FencedError extends Error {
  constructor(shardId: string, version: number) {
    super(`shard ${shardId}: manifest version ${version} already published by another writer`);
  }
}

class SegmentMissingError extends Error {}

interface LoadedSegment {
  entries: Entry[];
  bytes: number;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

export class ShardEngine {
  private o: Required<ShardEngineOptions>;
  private manifest!: Manifest;
  private mem = new Map<string, MemEntry>();
  private memBytes = 0;
  private frozen: Map<string, MemEntry> | null = null;
  private nextSeq = 1;
  private cache = new Map<string, LoadedSegment>();
  private cacheUsed = 0;
  private blooms = new Map<string, Bloom>();
  private maintenance: Promise<void> = Promise.resolve();
  private fenced = false;
  readonly counters = { cacheHits: 0, cacheMisses: 0, bloomSkips: 0, rangeSkips: 0, flushes: 0, compactions: 0 };

  constructor(opts: ShardEngineOptions) {
    this.o = {
      prefix: "poste",
      flushEntries: 2000,
      flushBytes: 1 << 20,
      maxL0Segments: 4,
      l1SegmentEntries: 4000,
      cacheBytes: 32 << 20,
      ...opts,
    };
  }

  private get base() {
    return `${this.o.prefix}/shards/${this.o.shardId}`;
  }
  private manifestKey(v: number) {
    return `${this.base}/manifest/${String(v).padStart(12, "0")}.json`;
  }

  /** Load the latest manifest and replay the WAL. Costs 1 GET when empty, else 2 GETs. */
  async open(): Promise<void> {
    let v = Number((await this.o.wal.getMeta("manifestVersion")) ?? 0);
    let current: Manifest = { version: 0, shardId: this.o.shardId, walSeq: 0, l0: [], l1: [] };
    if (v > 0) current = await this.readManifest(v);
    // Probe forward: a crash can leave a published manifest that local meta doesn't know about yet.
    for (;;) {
      const next = await this.o.store.get(this.manifestKey(v + 1));
      if (!next) break;
      current = JSON.parse(dec.decode(next));
      v++;
    }
    this.manifest = current;
    await this.o.wal.setMeta("manifestVersion", String(v));

    const pending = await this.o.wal.readFrom(current.walSeq);
    let maxSeq = current.walSeq;
    for (const e of pending) {
      this.applyMem(e);
      maxSeq = Math.max(maxSeq, e.seq);
    }
    this.nextSeq = maxSeq + 1;
  }

  private async readManifest(v: number): Promise<Manifest> {
    const body = await this.o.store.get(this.manifestKey(v));
    if (!body) throw new Error(`shard ${this.o.shardId}: manifest ${v} missing`);
    return JSON.parse(dec.decode(body));
  }

  private applyMem(e: WalEntry) {
    const prev = this.mem.get(e.key);
    if (prev) this.memBytes -= approxSize(e.key, prev.value);
    this.mem.set(e.key, { value: e.value, seq: e.seq });
    this.memBytes += approxSize(e.key, e.value);
  }

  /** Durably append a batch to the WAL and apply it. The batch is atomic. */
  async write(batch: { key: string; value: Row | null }[]): Promise<void> {
    if (this.fenced) throw new Error(`shard ${this.o.shardId} is fenced`);
    const entries = batch.map((b) => ({ seq: this.nextSeq++, key: b.key, value: b.value }));
    await this.o.wal.append(entries);
    for (const e of entries) this.applyMem(e);
  }

  needsFlush(): boolean {
    return this.mem.size >= this.o.flushEntries || this.memBytes >= this.o.flushBytes;
  }

  hasUnflushed(): boolean {
    return this.mem.size > 0;
  }

  async get(key: string): Promise<Row | null> {
    const m = this.mem.get(key) ?? this.frozen?.get(key);
    if (m) return m.value;
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.getFromSegments(key, this.manifest);
      } catch (e) {
        // Compaction removed a segment between reading the manifest and loading it. Retry once.
        if (e instanceof SegmentMissingError && attempt === 0) continue;
        throw e;
      }
    }
  }

  private async getFromSegments(key: string, man: Manifest): Promise<Row | null> {
    const candidates: SegmentMeta[] = [];
    for (let i = man.l0.length - 1; i >= 0; i--) candidates.push(man.l0[i]);
    const l1 = man.l1.find((s) => key >= s.minKey && key <= s.maxKey);
    if (l1) candidates.push(l1);
    for (const seg of candidates) {
      if (key < seg.minKey || key > seg.maxKey) {
        this.counters.rangeSkips++;
        continue;
      }
      if (!this.bloom(seg).mayContain(key)) {
        this.counters.bloomSkips++;
        continue;
      }
      const loaded = await this.loadSegment(seg);
      const i = search(loaded.entries, key);
      if (i >= 0) return loaded.entries[i][1];
    }
    return null;
  }

  /** All live rows whose key starts with prefix, sorted by key. */
  async scan(prefix: string): Promise<[string, Row][]> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.scanOnce(prefix, this.manifest);
      } catch (e) {
        if (e instanceof SegmentMissingError && attempt === 0) continue;
        throw e;
      }
    }
  }

  private async scanOnce(prefix: string, man: Manifest): Promise<[string, Row][]> {
    const end = prefix + "￿";
    const overlaps = (s: SegmentMeta) => s.maxKey >= prefix && s.minKey < end;
    const merged = new Map<string, Row | null>();
    // Oldest data first, newer overwrites.
    const segs = [...man.l1.filter(overlaps), ...man.l0.filter(overlaps)];
    const loaded = await Promise.all(segs.map((s) => this.loadSegment(s)));
    for (const seg of loaded) {
      for (const [k, v] of seg.entries) if (k.startsWith(prefix)) merged.set(k, v);
    }
    for (const src of [this.frozen, this.mem]) {
      if (!src) continue;
      for (const [k, e] of src) if (k.startsWith(prefix)) merged.set(k, e.value);
    }
    const out: [string, Row][] = [];
    for (const [k, v] of merged) if (v !== null) out.push([k, v]);
    return out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  }

  private bloom(seg: SegmentMeta): Bloom {
    let b = this.blooms.get(seg.key);
    if (!b) {
      b = Bloom.fromBase64(seg.bloom, seg.bloomK);
      this.blooms.set(seg.key, b);
    }
    return b;
  }

  private async loadSegment(seg: SegmentMeta): Promise<LoadedSegment> {
    const hit = this.cache.get(seg.key);
    if (hit) {
      this.counters.cacheHits++;
      this.cache.delete(seg.key);
      this.cache.set(seg.key, hit); // LRU: move to newest
      return hit;
    }
    this.counters.cacheMisses++;
    const body = await this.o.store.get(seg.key);
    if (!body) throw new SegmentMissingError(seg.key);
    const loaded: LoadedSegment = { entries: JSON.parse(dec.decode(body)).entries, bytes: body.byteLength };
    this.cachePut(seg.key, loaded);
    return loaded;
  }

  private cachePut(key: string, seg: LoadedSegment) {
    if (seg.bytes > this.o.cacheBytes) return;
    this.cache.set(key, seg);
    this.cacheUsed += seg.bytes;
    for (const [k, v] of this.cache) {
      if (this.cacheUsed <= this.o.cacheBytes) break;
      this.cache.delete(k);
      this.cacheUsed -= v.bytes;
    }
  }

  private cacheDrop(key: string) {
    const v = this.cache.get(key);
    if (v) {
      this.cache.delete(key);
      this.cacheUsed -= v.bytes;
    }
    this.blooms.delete(key);
  }

  /** Write the memtable as a level-0 segment and publish a new manifest. Serialized. */
  flush(): Promise<void> {
    const run = this.maintenance.then(() => this.flushNow());
    this.maintenance = run.catch(() => {});
    return run;
  }

  private async flushNow(): Promise<void> {
    if (this.mem.size === 0) return;
    this.frozen = this.mem;
    this.mem = new Map();
    this.memBytes = 0;
    try {
      let maxSeq = 0;
      const entries: Entry[] = [];
      for (const [k, e] of this.frozen) {
        entries.push([k, e.value]);
        maxSeq = Math.max(maxSeq, e.seq);
      }
      entries.sort((a, b) => (a[0] < b[0] ? -1 : 1));
      const seg = await this.writeSegment(0, entries);
      await this.publish({ ...this.manifest, walSeq: maxSeq, l0: [...this.manifest.l0, seg] });
      await this.o.wal.truncateThrough(maxSeq);
      this.counters.flushes++;
    } catch (e) {
      // Put the frozen entries back under anything written since, so nothing is lost.
      for (const [k, v] of this.frozen) if (!this.mem.has(k)) this.mem.set(k, v);
      this.memBytes = [...this.mem].reduce((n, [k, v]) => n + approxSize(k, v.value), 0);
      throw e;
    } finally {
      this.frozen = null;
    }
    if (this.manifest.l0.length > this.o.maxL0Segments) await this.compactNow();
  }

  compact(): Promise<void> {
    const run = this.maintenance.then(() => this.compactNow());
    this.maintenance = run.catch(() => {});
    return run;
  }

  /** Merge all level-0 and level-1 segments into new non-overlapping level-1 segments. */
  private async compactNow(): Promise<void> {
    const old = [...this.manifest.l1, ...this.manifest.l0];
    if (old.length <= 1 && this.manifest.l0.length === 0) return;
    const merged = new Map<string, Row | null>();
    for (const s of old) for (const [k, v] of (await this.loadSegment(s)).entries) merged.set(k, v);
    // A full merge sees every version, so tombstones can be dropped.
    const live: Entry[] = [...merged].filter(([, v]) => v !== null).sort((a, b) => (a[0] < b[0] ? -1 : 1));
    const l1: SegmentMeta[] = [];
    for (let i = 0; i < live.length; i += this.o.l1SegmentEntries) {
      l1.push(await this.writeSegment(1, live.slice(i, i + this.o.l1SegmentEntries)));
    }
    await this.publish({ ...this.manifest, l0: [], l1 });
    // Segments are referenced only by this shard's manifest, so delete them now.
    // (Shard split will share segments; it needs reference tracking before this is safe.)
    for (const s of old) {
      this.cacheDrop(s.key);
      await this.o.store.delete(s.key);
    }
    this.counters.compactions++;
  }

  private async writeSegment(level: 0 | 1, entries: Entry[]): Promise<SegmentMeta> {
    const id = `${String(this.manifest.version + 1).padStart(12, "0")}-${level}-${crypto.randomUUID().slice(0, 8)}`;
    const key = `${this.base}/seg/${id}.json`;
    const body = enc.encode(JSON.stringify({ entries }));
    await this.o.store.put(key, body);
    const bloom = Bloom.forCount(entries.length);
    for (const [k] of entries) bloom.add(k);
    const meta: SegmentMeta = {
      key,
      level,
      count: entries.length,
      bytes: body.byteLength,
      minKey: entries[0]?.[0] ?? "",
      maxKey: entries[entries.length - 1]?.[0] ?? "",
      bloom: bloom.toBase64(),
      bloomK: bloom.k,
    };
    this.cachePut(key, { entries, bytes: body.byteLength });
    this.blooms.set(key, bloom);
    return meta;
  }

  /** The durable step: create manifest version N+1, failing if someone else already did. */
  private async publish(next: Omit<Manifest, "version">): Promise<void> {
    const version = this.manifest.version + 1;
    const m: Manifest = { ...next, version };
    const ok = await this.o.store.put(this.manifestKey(version), enc.encode(JSON.stringify(m)), { ifNoneMatch: true });
    if (!ok) {
      this.fenced = true;
      throw new FencedError(this.o.shardId, version);
    }
    this.manifest = m;
    await this.o.wal.setMeta("manifestVersion", String(version));
    // Keep the previous manifest for debugging; drop older ones.
    if (version > 2) await this.o.store.delete(this.manifestKey(version - 2));
  }

  stats() {
    return {
      shardId: this.o.shardId,
      manifestVersion: this.manifest.version,
      memtableEntries: this.mem.size,
      memtableBytes: this.memBytes,
      l0Segments: this.manifest.l0.length,
      l1Segments: this.manifest.l1.length,
      segmentEntries: [...this.manifest.l0, ...this.manifest.l1].reduce((n, s) => n + s.count, 0),
      cacheBytes: this.cacheUsed,
      ...this.counters,
    };
  }
}

function approxSize(key: string, value: Row | null) {
  return key.length + (value ? JSON.stringify(value).length : 4) + 16;
}

function search(entries: Entry[], key: string): number {
  let lo = 0;
  let hi = entries.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const k = entries[mid][0];
    if (k === key) return mid;
    if (k < key) lo = mid + 1;
    else hi = mid - 1;
  }
  return -1;
}
