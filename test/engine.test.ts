import { describe, expect, it } from "vitest";
import { FencedError, ShardEngine } from "../src/engine/shard-engine";
import { TestShard } from "./helpers";

const k = (n: number) => `t\u0000${String(n).padStart(6, "0")}`;

describe("ShardEngine", () => {
  it("reads its own writes from the memtable without touching object storage", async () => {
    const s = await new TestShard().open();
    s.store.reset();
    await s.engine.write([{ key: k(1), value: { a: 1 } }]);
    expect(await s.engine.get(k(1))).toEqual({ a: 1 });
    expect(s.store.snapshot().ops.get.count).toBe(0);
    expect(s.store.snapshot().ops.put.count).toBe(0);
  });

  it("flush writes one segment and one manifest", async () => {
    const s = await new TestShard().open();
    await s.engine.write([1, 2, 3].map((n) => ({ key: k(n), value: { n } })));
    s.store.reset();
    await s.engine.flush();
    expect(s.store.snapshot().ops.put.count).toBe(2);
    expect(s.wal.entries).toHaveLength(0);
    expect(await s.engine.get(k(2))).toEqual({ n: 2 });
  });

  it("recovers flushed and unflushed data after restart", async () => {
    const s = await new TestShard().open();
    await s.engine.write([{ key: k(1), value: { v: "flushed" } }]);
    await s.engine.flush();
    await s.engine.write([{ key: k(2), value: { v: "wal only" } }, { key: k(1), value: { v: "updated" } }]);
    await s.restart();
    expect(await s.engine.get(k(1))).toEqual({ v: "updated" });
    expect(await s.engine.get(k(2))).toEqual({ v: "wal only" });
  });

  it("uses bloom filters so a cold miss costs no GET", async () => {
    const s = await new TestShard().open();
    await s.engine.write(Array.from({ length: 500 }, (_, i) => ({ key: k(i * 2), value: { i } })));
    await s.engine.flush();
    await s.restart();
    s.store.reset();
    let gets = 0;
    for (let i = 1; i < 200; i += 2) {
      expect(await s.engine.get(k(i))).toBeNull();
    }
    gets = s.store.snapshot().ops.get.count;
    // ~1% false positives at 10 bits/key; one cached GET at most.
    expect(gets).toBeLessThanOrEqual(1);
  });

  it("finds a manifest published just before a crash (local meta not yet updated)", async () => {
    const s = await new TestShard().open();
    await s.engine.write([{ key: k(1), value: { a: 1 } }]);
    await s.engine.flush();
    // Simulate: manifest 1 was published, but the meta write and WAL truncation were lost.
    s.wal.meta.set("manifestVersion", "0");
    await s.restart();
    expect(s.engine.stats().manifestVersion).toBe(1);
    expect(await s.engine.get(k(1))).toEqual({ a: 1 });
  });

  it("compaction merges segments, drops tombstones and deletes old objects", async () => {
    const s = await new TestShard({ maxL0Segments: 100, l1SegmentEntries: 50 }).open();
    for (let batch = 0; batch < 5; batch++) {
      await s.engine.write(Array.from({ length: 40 }, (_, i) => ({ key: k(batch * 20 + i), value: { batch } })));
      await s.engine.flush();
    }
    await s.engine.write([{ key: k(0), value: null }]);
    await s.engine.flush();
    await s.engine.compact();
    const st = s.engine.stats();
    expect(st.l0Segments).toBe(0);
    expect(st.segmentEntries).toBe(119); // keys 0..119, minus deleted 0
    expect(st.l1Segments).toBe(3);
    const segObjects = [...s.raw.objects.keys()].filter((x) => x.includes("/seg/"));
    expect(segObjects).toHaveLength(3);
    await s.restart();
    expect(await s.engine.get(k(0))).toBeNull();
    expect(await s.engine.get(k(30))).toEqual({ batch: 1 }); // batch 1 overwrote batch 0 at key 30
    expect((await s.engine.scan("t\u0000")).length).toBe(119);
  });

  it("compacts automatically once level 0 is over its limit", async () => {
    const s = await new TestShard({ maxL0Segments: 2 }).open();
    for (let i = 0; i < 3; i++) {
      await s.engine.write([{ key: k(i), value: { i } }]);
      await s.engine.flush();
    }
    expect(s.engine.stats().l0Segments).toBe(0);
    expect(s.engine.stats().compactions).toBe(1);
  });

  it("a second writer on the same shard is fenced by the conditional manifest write", async () => {
    const s = await new TestShard().open();
    const zombie = new ShardEngine({ shardId: "s0", store: s.store, wal: s.wal });
    await zombie.open();
    await s.engine.write([{ key: k(1), value: { by: "a" } }]);
    await s.engine.flush();
    await zombie.write([{ key: k(2), value: { by: "zombie" } }]);
    await expect(zombie.flush()).rejects.toBeInstanceOf(FencedError);
    await expect(zombie.write([{ key: k(3), value: {} }])).rejects.toThrow(/fenced/);
  });

  it("keeps data when a flush fails and retries cleanly", async () => {
    const s = await new TestShard().open();
    await s.engine.write([{ key: k(1), value: { a: 1 } }]);
    const realPut = s.raw.put.bind(s.raw);
    s.raw.put = async () => { throw new Error("network down"); };
    await expect(s.engine.flush()).rejects.toThrow("network down");
    expect(await s.engine.get(k(1))).toEqual({ a: 1 });
    s.raw.put = realPut;
    await s.engine.flush();
    await s.restart();
    expect(await s.engine.get(k(1))).toEqual({ a: 1 });
  });

  it("writes during a flush land in the next segment", async () => {
    const s = await new TestShard().open();
    await s.engine.write([{ key: k(1), value: { v: 1 } }]);
    const flushing = s.engine.flush();
    await s.engine.write([{ key: k(1), value: { v: 2 } }]);
    expect(await s.engine.get(k(1))).toEqual({ v: 2 });
    await flushing;
    expect(await s.engine.get(k(1))).toEqual({ v: 2 });
    await s.engine.flush();
    await s.restart();
    expect(await s.engine.get(k(1))).toEqual({ v: 2 });
  });
});
