/**
 * Checks R2 conditional create (through the Workers binding) and R2 latency from a Durable
 * Object placed in APAC, the same shape as the shard DO. Results are in docs/STEP1.md.
 *
 * Deploy as its own throwaway Worker with an R2 binding BUCKET (a test bucket), a SQLite DO
 * class Probe bound as PROBE, and a cron trigger. The first scheduled run writes
 * results/probe.json to the bucket; later runs do nothing. Delete the Worker and the bucket
 * afterwards. It has no HTTP endpoint, so nothing is exposed while it runs.
 */
import { DurableObject } from "cloudflare:workers";

const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return +s[Math.min(s.length - 1, Math.floor(p * s.length))].toFixed(1); };
const stats = (a) => ({ n: a.length, p50: pct(a, 0.5), p99: pct(a, 0.99), max: +Math.max(...a).toFixed(1) });

export class Probe extends DurableObject {
  async run() {
    const b = this.env.BUCKET;
    const run = `probe-${crypto.randomUUID()}`;
    const keys = [];
    const t = async (fn) => { const s = performance.now(); const r = await fn(); return [r, performance.now() - s]; };
    const out = {};
    try {
      // 1. Sequential conditional create, as manifest publishing does it.
      const k1 = `${run}/manifest-1`; keys.push(k1);
      const first = await b.put(k1, "first", { onlyIf: { etagDoesNotMatch: "*" } });
      const second = await b.put(k1, "second", { onlyIf: { etagDoesNotMatch: "*" } });
      const stored = await (await b.get(k1)).text();
      out.sequential = { first: first !== null, second: second !== null, stored, ok: first !== null && second === null && stored === "first" };

      // 2. Ten writers race to create the same key: exactly one may win.
      const k2 = `${run}/manifest-race`; keys.push(k2);
      const res = await Promise.all(Array.from({ length: 10 }, (_, i) => b.put(k2, `w${i}`, { onlyIf: { etagDoesNotMatch: "*" } }).then((r) => r !== null, (e) => `error: ${e}`)));
      const winners = res.filter((r) => r === true).length;
      const raceStored = await (await b.get(k2)).text();
      out.race = { writers: 10, winners, errors: res.filter((r) => typeof r === "string"), stored: raceStored, ok: winners === 1 };

      // 3. Latency: small conditional creates (manifest-sized), 256 KiB segment PUTs and GETs.
      const small = [], segPut = [], segGet = [];
      const seg = new Uint8Array(256 * 1024); crypto.getRandomValues(seg.subarray(0, 65536));
      for (let i = 0; i < 20; i++) {
        const km = `${run}/m-${i}`; keys.push(km);
        small.push((await t(() => b.put(km, `{"n":${i}}`, { onlyIf: { etagDoesNotMatch: "*" } })))[1]);
        const ks = `${run}/seg-${i}`; keys.push(ks);
        segPut.push((await t(() => b.put(ks, seg)))[1]);
        segGet.push((await t(async () => new Uint8Array(await (await b.get(ks)).arrayBuffer())))[1]);
      }
      const miss = [];
      for (let i = 0; i < 10; i++) miss.push((await t(() => b.get(`${run}/absent-${i}`)))[1]);
      out.latencyMs = { manifestPut: stats(small), segmentPut256k: stats(segPut), segmentGet256k: stats(segGet), getMissing: stats(miss) };
    } catch (e) {
      out.error = String(e && e.stack || e);
    } finally {
      for (let i = 0; i < keys.length; i += 500) await b.delete(keys.slice(i, i + 500));
      out.leftover = (await b.list({ prefix: run })).objects.length;
    }
    return out;
  }
}

export default {
  async fetch() {
    return new Response("not found", { status: 404 });
  },
  async scheduled(_event, env, ctx) {
    const done = await env.BUCKET.head("results/probe.json");
    if (done) return;
    const stub = env.PROBE.get(env.PROBE.idFromName("probe"), { locationHint: "apac" });
    const result = await stub.run();
    await env.BUCKET.put("results/probe.json", JSON.stringify({ at: new Date().toISOString(), ...result }), { onlyIf: { etagDoesNotMatch: "*" } });
  },
};
