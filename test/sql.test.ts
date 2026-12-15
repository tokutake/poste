import { beforeEach, describe, expect, it } from "vitest";
import { TestShard } from "./helpers";

let s: TestShard;
beforeEach(async () => {
  s = await new TestShard().open();
});

describe("SQL", () => {
  it("creates, inserts and selects with point lookups and scans", async () => {
    await s.q("CREATE TABLE users (id int PRIMARY KEY, name text NOT NULL, age int)");
    const ins = await s.q("INSERT INTO users (id, name, age) VALUES (1, 'ann', 30), (2, 'bob', NULL), ($1, $2, $3)", [3, "cy", 41]);
    expect(ins.command).toBe("INSERT 0 3");

    const point = await s.q("SELECT name FROM users WHERE id = 2");
    expect(point.access).toBe("point");
    expect(point.rows).toEqual([["bob"]]);

    const scan = await s.q("SELECT id, name FROM users WHERE age > 25 ORDER BY age DESC");
    expect(scan.access).toBe("scan");
    expect(scan.rows).toEqual([[3, "cy"], [1, "ann"]]);

    expect(await s.rows("SELECT * FROM users ORDER BY id LIMIT 1 OFFSET 1")).toEqual([[2, "bob", null]]);
    expect(await s.rows("SELECT count(*) FROM users")).toEqual([[3]]);
    expect(await s.rows("SELECT id FROM users WHERE id = '3'")).toEqual([[3]]);
  });

  it("follows SQL null semantics", async () => {
    await s.q("CREATE TABLE t (id int PRIMARY KEY, x int)");
    await s.q("INSERT INTO t VALUES (1, NULL), (2, 5)");
    expect(await s.rows("SELECT id FROM t WHERE x <> 5")).toEqual([]);
    expect(await s.rows("SELECT id FROM t WHERE x IS NULL")).toEqual([[1]]);
    expect(await s.rows("SELECT id FROM t WHERE x = 5 OR x IS NULL ORDER BY id")).toEqual([[1], [2]]);
    expect(await s.rows("SELECT id FROM t ORDER BY x")).toEqual([[2], [1]]); // NULLS LAST
  });

  it("enforces primary-key uniqueness, including against flushed data after a restart", async () => {
    await s.q("CREATE TABLE t (id text PRIMARY KEY)");
    await s.q("INSERT INTO t VALUES ('a')");
    await expect(s.q("INSERT INTO t VALUES ('a')")).rejects.toMatchObject({ code: "23505" });
    await expect(s.q("INSERT INTO t VALUES ('b'), ('b')")).rejects.toMatchObject({ code: "23505" });
    expect(await s.rows("SELECT count(*) FROM t")).toEqual([[1]]); // failed batch wrote nothing
    await s.engine.flush();
    await s.restart();
    await expect(s.q("INSERT INTO t VALUES ('a')")).rejects.toMatchObject({ code: "23505" });
  });

  it("supports uuid, composite and text keys", async () => {
    await s.q("CREATE TABLE u (id uuid PRIMARY KEY, v text)");
    const id = "6F9619FF-8B86-D011-B42D-00CF4FC964FF";
    await s.q("INSERT INTO u VALUES ($1, 'x')", [id]);
    expect(await s.rows("SELECT id FROM u WHERE id = $1", [id.toLowerCase()])).toEqual([[id.toLowerCase()]]);

    await s.q("CREATE TABLE c (tenant text, n int, v text, PRIMARY KEY (tenant, n))");
    await s.q("INSERT INTO c VALUES ('a', 1, 'x'), ('a', 2, 'y'), ('b', 1, 'z')");
    const r = await s.q("SELECT v FROM c WHERE tenant = 'a' AND n = 2");
    expect(r.access).toBe("point");
    expect(r.rows).toEqual([["y"]]);
    await expect(s.q("INSERT INTO c VALUES ('a', 1, 'dup')")).rejects.toMatchObject({ code: "23505" });
  });

  it("gives tables without a primary key a hidden row id", async () => {
    await s.q("CREATE TABLE logs (msg text)");
    await s.q("INSERT INTO logs VALUES ('x'), ('x')");
    const r = await s.q("SELECT * FROM logs");
    expect(r.columns).toEqual(["msg"]);
    expect(r.rows).toEqual([["x"], ["x"]]);
    expect((await s.q("DELETE FROM logs WHERE msg = 'x'")).command).toBe("DELETE 2");
  });

  it("updates rows, including primary-key changes", async () => {
    await s.q("CREATE TABLE t (id int PRIMARY KEY, v int)");
    await s.q("INSERT INTO t VALUES (1, 10), (2, 20), (3, 30)");
    expect((await s.q("UPDATE t SET v = v + 1 WHERE v >= 20 RETURNING id, v")).rows).toEqual([[2, 21], [3, 31]]);
    await s.q("UPDATE t SET id = 9 WHERE id = 1");
    expect(await s.rows("SELECT id, v FROM t ORDER BY id")).toEqual([[2, 21], [3, 31], [9, 10]]);
    await expect(s.q("UPDATE t SET id = 2 WHERE id = 3")).rejects.toMatchObject({ code: "23505" });
    // Swapping keys in one statement is fine.
    await s.q("UPDATE t SET id = 5 - id WHERE id = 2 OR id = 3");
    expect(await s.rows("SELECT id, v FROM t ORDER BY id")).toEqual([[2, 31], [3, 21], [9, 10]]);
  });

  it("deletes and drops", async () => {
    await s.q("CREATE TABLE t (id int PRIMARY KEY)");
    await s.q("INSERT INTO t VALUES (1), (2)");
    expect((await s.q("DELETE FROM t WHERE id = 1 RETURNING *")).rows).toEqual([[1]]);
    await s.engine.flush();
    await s.restart();
    expect(await s.rows("SELECT id FROM t")).toEqual([[2]]);
    await s.q("DROP TABLE t");
    await expect(s.q("SELECT * FROM t")).rejects.toMatchObject({ code: "42P01" });
    await s.q("CREATE TABLE t (id int PRIMARY KEY)");
    expect(await s.rows("SELECT * FROM t")).toEqual([]);
  });

  it("validates types and constraints", async () => {
    await s.q("CREATE TABLE t (id int PRIMARY KEY, n text NOT NULL, b boolean, ts timestamptz, j jsonb)");
    await expect(s.q("INSERT INTO t (id) VALUES (1)")).rejects.toMatchObject({ code: "23502" });
    await expect(s.q("INSERT INTO t VALUES ('x', 'a', true, NULL, NULL)")).rejects.toMatchObject({ code: "22P02" });
    await s.q("INSERT INTO t VALUES (1, 'a', 't', '2026-12-15T00:00:00Z', '{\"k\": 1}')");
    expect(await s.rows("SELECT b, ts, j FROM t")).toEqual([[true, "2026-12-15T00:00:00.000Z", '{"k": 1}']]);
    await expect(s.q("SELECT nope FROM t")).rejects.toMatchObject({ code: "42703" });
  });

  it("answers client probes and rejects transactions clearly", async () => {
    expect(await s.rows("SELECT 1")).toEqual([[1]]);
    await expect(s.q("BEGIN")).rejects.toMatchObject({ code: "0A000" });
  });

  it("keeps the catalog across restarts", async () => {
    await s.q("CREATE TABLE t (id int PRIMARY KEY)");
    await s.q("INSERT INTO t VALUES (7)");
    await s.engine.flush();
    await s.restart();
    expect(await s.rows("SELECT id FROM t")).toEqual([[7]]);
  });
});
