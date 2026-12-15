/**
 * Minimal object-store interface. Every implementation maps to one S3-compatible
 * request per call, so the counters in InstrumentedStore equal billed requests.
 */
export interface PutOptions {
  /** Create only: fail if the key already exists (S3 `If-None-Match: *`). */
  ifNoneMatch?: boolean;
}

export interface ObjectStore {
  get(key: string): Promise<Uint8Array | null>;
  /** Returns false when a conditional put lost (the object already existed). */
  put(key: string, body: Uint8Array, opts?: PutOptions): Promise<boolean>;
  delete(key: string): Promise<void>;
  /** Keys under a prefix, sorted ascending. */
  list(prefix: string): Promise<string[]>;
}

export class MemoryStore implements ObjectStore {
  readonly objects = new Map<string, Uint8Array>();
  constructor(private latencyMs = 0) {}

  private async delay() {
    if (this.latencyMs > 0) await new Promise((r) => setTimeout(r, this.latencyMs));
  }
  async get(key: string) {
    await this.delay();
    return this.objects.get(key) ?? null;
  }
  async put(key: string, body: Uint8Array, opts?: PutOptions) {
    await this.delay();
    if (opts?.ifNoneMatch && this.objects.has(key)) return false;
    this.objects.set(key, body.slice());
    return true;
  }
  async delete(key: string) {
    await this.delay();
    this.objects.delete(key);
  }
  async list(prefix: string) {
    await this.delay();
    return [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
  }
}

export type OpKind = "get" | "put" | "delete" | "list";

export interface OpStats {
  count: number;
  bytes: number;
  totalMs: number;
  maxMs: number;
  samples: number[];
}

export interface StoreStats {
  ops: Record<OpKind, Omit<OpStats, "samples"> & { p50Ms: number; p99Ms: number }>;
  /** S3/R2 billing classes: A = PUT/LIST, B = GET. DELETE is free on R2. */
  classA: number;
  classB: number;
}

const SAMPLE_CAP = 2048;

/** Wraps a store and records request counts, bytes and latency per operation. */
export class InstrumentedStore implements ObjectStore {
  private stats: Record<OpKind, OpStats> = InstrumentedStore.empty();

  constructor(private inner: ObjectStore, private now: () => number = () => Date.now()) {}

  private static empty(): Record<OpKind, OpStats> {
    const z = (): OpStats => ({ count: 0, bytes: 0, totalMs: 0, maxMs: 0, samples: [] });
    return { get: z(), put: z(), delete: z(), list: z() };
  }

  private async time<T>(kind: OpKind, fn: () => Promise<T>, bytes: (r: T) => number): Promise<T> {
    const start = this.now();
    const result = await fn();
    const ms = this.now() - start;
    const s = this.stats[kind];
    s.count++;
    s.bytes += bytes(result);
    s.totalMs += ms;
    s.maxMs = Math.max(s.maxMs, ms);
    if (s.samples.length < SAMPLE_CAP) s.samples.push(ms);
    else s.samples[Math.floor(Math.random() * SAMPLE_CAP)] = ms;
    return result;
  }

  get(key: string) {
    return this.time("get", () => this.inner.get(key), (r) => r?.byteLength ?? 0);
  }
  put(key: string, body: Uint8Array, opts?: PutOptions) {
    return this.time("put", () => this.inner.put(key, body, opts), () => body.byteLength);
  }
  delete(key: string) {
    return this.time("delete", () => this.inner.delete(key), () => 0);
  }
  list(prefix: string) {
    return this.time("list", () => this.inner.list(prefix), () => 0);
  }

  reset() {
    this.stats = InstrumentedStore.empty();
  }

  snapshot(): StoreStats {
    const pct = (xs: number[], p: number) => {
      if (xs.length === 0) return 0;
      const sorted = [...xs].sort((a, b) => a - b);
      return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
    };
    const ops = {} as StoreStats["ops"];
    for (const k of Object.keys(this.stats) as OpKind[]) {
      const { samples, ...rest } = this.stats[k];
      ops[k] = { ...rest, p50Ms: pct(samples, 50), p99Ms: pct(samples, 99) };
    }
    return { ops, classA: ops.put.count + ops.list.count, classB: ops.get.count };
  }
}
