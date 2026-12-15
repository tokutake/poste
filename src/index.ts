import type { Value } from "./engine/types";
import type { Env } from "./env";
import { parse, SqlError } from "./sql/parser";

export { ShardDO } from "./shard-do";

// Step 1: one shard owns the whole key space. Step 2 replaces this with the Controller's routing table.
const SHARD_NAME = "shard-0";

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function sqlError(code: string, message: string) {
  return json({ error: { code, message } }, 400);
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    if (env.POSTE_TOKEN && req.headers.get("authorization") !== `Bearer ${env.POSTE_TOKEN}`) {
      return json({ error: { code: "28000", message: "unauthorized" } }, 401);
    }
    const url = new URL(req.url);
    const shard = env.SHARD.get(env.SHARD.idFromName(SHARD_NAME));

    if (req.method === "POST" && url.pathname === "/query") {
      let body: { sql?: unknown; params?: unknown };
      try {
        body = await req.json();
      } catch {
        return sqlError("08P01", "request body must be JSON: {\"sql\": \"...\", \"params\": [...]}");
      }
      if (typeof body.sql !== "string") return sqlError("08P01", "missing \"sql\" string");
      const params = (Array.isArray(body.params) ? body.params : []) as Value[];
      const started = Date.now();
      let stmt;
      try {
        stmt = parse(body.sql);
      } catch (e) {
        if (e instanceof SqlError) return sqlError(e.code, e.message);
        throw e;
      }
      const reply = await shard.execute(stmt, params);
      if (!reply.ok) return sqlError(reply.code, reply.message);
      return json({ ...reply.result, timing: { totalMs: Date.now() - started }, objectStore: reply.store });
    }
    if (req.method === "GET" && url.pathname === "/stats") return json(await shard.stats());
    if (req.method === "POST" && url.pathname === "/admin/flush") {
      await shard.flush();
      return json(await shard.stats());
    }
    if (req.method === "POST" && url.pathname === "/admin/reset-stats") {
      await shard.resetStats();
      return json({ ok: true });
    }
    return json({ error: { code: "08P01", message: "POST /query, GET /stats, POST /admin/flush" } }, 404);
  },
};
