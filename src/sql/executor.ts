import { encodeKey, rowKey, tablePrefix, type KeyValue } from "../engine/keys";
import type { ShardEngine } from "../engine/shard-engine";
import type { Row, Value } from "../engine/types";
import type { ColumnDef, ColumnType, Expr, Statement } from "./ast";
import { SqlError } from "./parser";

export interface TableDef {
  name: string;
  columns: ColumnDef[];
  /** Empty means the table uses a hidden `__rowid` key. */
  primaryKey: string[];
}

export interface QueryResult {
  command: string;
  columns: string[];
  rows: Value[][];
  rowCount: number;
  /** How the statement reached storage: "point" (key lookups) or "scan". */
  access?: "point" | "scan" | "none";
}

const CATALOG = "__catalog";
const ROWID = "__rowid";

/** Serializes write statements so read-check-write (PK uniqueness) can't interleave across awaits. */
class Mutex {
  private tail: Promise<void> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const res = this.tail.then(fn);
    this.tail = res.then(() => {}, () => {});
    return res;
  }
}

/**
 * Plans and executes one statement against a single shard. In step 1 this runs inside the
 * shard Durable Object next to its catalog; once the catalog moves to the Controller (step 2)
 * planning moves to the Worker and only key/scan operations go to shards.
 */
export class Executor {
  private catalog: Map<string, TableDef> | null = null;
  private writes = new Mutex();

  constructor(private engine: ShardEngine) {}

  async execute(stmt: Statement, params: Value[] = []): Promise<QueryResult> {
    switch (stmt.kind) {
      case "select":
        return this.select(stmt, params);
      case "begin":
      case "commit":
      case "rollback":
        throw new SqlError("multi-statement transactions are not supported yet; each statement commits on its own", "0A000");
      default:
        return this.writes.run(() => this.write(stmt, params));
    }
  }

  private async write(stmt: Statement, params: Value[]): Promise<QueryResult> {
    switch (stmt.kind) {
      case "create": return this.create(stmt);
      case "drop": return this.drop(stmt);
      case "insert": return this.insert(stmt, params);
      case "update": return this.update(stmt, params);
      case "delete": return this.del(stmt, params);
      default: throw new Error("unreachable");
    }
  }

  // ---- catalog ----

  private async tables(): Promise<Map<string, TableDef>> {
    if (!this.catalog) {
      this.catalog = new Map();
      for (const [, row] of await this.engine.scan(tablePrefix(CATALOG))) {
        const def = JSON.parse(row.def as string) as TableDef;
        this.catalog.set(def.name, def);
      }
    }
    return this.catalog;
  }

  private async table(name: string): Promise<TableDef> {
    const t = (await this.tables()).get(name);
    if (!t) throw new SqlError(`relation "${name}" does not exist`, "42P01");
    return t;
  }

  private async create(s: Extract<Statement, { kind: "create" }>): Promise<QueryResult> {
    const tables = await this.tables();
    if (tables.has(s.table)) {
      if (s.ifNotExists) return { command: "CREATE TABLE", columns: [], rows: [], rowCount: 0 };
      throw new SqlError(`relation "${s.table}" already exists`, "42P07");
    }
    if (s.table.startsWith("__")) throw new SqlError("table names starting with __ are reserved", "42939");
    const names = new Set<string>();
    for (const c of s.columns) {
      if (names.has(c.name)) throw new SqlError(`column "${c.name}" specified more than once`, "42701");
      names.add(c.name);
    }
    for (const k of s.primaryKey) {
      const col = s.columns.find((c) => c.name === k);
      if (!col) throw new SqlError(`column "${k}" named in key does not exist`, "42703");
      if (col.type === "float" || col.type === "json") throw new SqlError(`type ${col.type} cannot be a primary key`, "0A000");
      col.notNull = true;
    }
    const def: TableDef = { name: s.table, columns: s.columns, primaryKey: s.primaryKey };
    await this.engine.write([{ key: rowKey(CATALOG, encodeKey([s.table])), value: { def: JSON.stringify(def) } }]);
    tables.set(s.table, def);
    return { command: "CREATE TABLE", columns: [], rows: [], rowCount: 0 };
  }

  private async drop(s: Extract<Statement, { kind: "drop" }>): Promise<QueryResult> {
    const tables = await this.tables();
    if (!tables.has(s.table)) {
      if (s.ifExists) return { command: "DROP TABLE", columns: [], rows: [], rowCount: 0 };
      throw new SqlError(`table "${s.table}" does not exist`, "42P01");
    }
    const rows = await this.engine.scan(tablePrefix(s.table));
    await this.engine.write([
      ...rows.map(([key]) => ({ key, value: null })),
      { key: rowKey(CATALOG, encodeKey([s.table])), value: null },
    ]);
    tables.delete(s.table);
    return { command: "DROP TABLE", columns: [], rows: [], rowCount: 0 };
  }

  // ---- reads ----

  /** Rows matching WHERE, using key lookups when WHERE pins every primary-key column. */
  private async matching(t: TableDef, where: Expr | null, params: Value[]) {
    const keys = pointKeys(t, where, params);
    let candidates: [string, Row][];
    let access: "point" | "scan";
    if (keys) {
      access = "point";
      candidates = [];
      for (const k of keys) {
        const key = rowKey(t.name, k);
        const row = await this.engine.get(key);
        if (row) candidates.push([key, row]);
      }
    } else {
      access = "scan";
      candidates = await this.engine.scan(tablePrefix(t.name));
    }
    const rows = where ? candidates.filter(([, r]) => evaluate(where, r, params) === true) : candidates;
    return { rows, access };
  }

  private async select(s: Extract<Statement, { kind: "select" }>, params: Value[]): Promise<QueryResult> {
    if (!s.table) {
      const row: Row = {};
      return {
        command: "SELECT",
        columns: s.columns.map((c) => c.alias ?? "?column?"),
        rows: [s.columns.map((c) => (c.expr === "*" ? null : evaluate(c.expr, row, params)))],
        rowCount: 1,
        access: "none",
      };
    }
    const t = await this.table(s.table);
    const { rows: matched, access } = await this.matching(t, s.where, params);
    if (s.count) return { command: "SELECT", columns: [s.columns[0].alias!], rows: [[matched.length]], rowCount: 1, access };

    let rows = matched.map(([, r]) => r);
    if (s.orderBy.length) {
      rows.sort((a, b) => {
        for (const o of s.orderBy) {
          const c = compareForSort(evaluate(o.expr, a, params), evaluate(o.expr, b, params), o.desc);
          if (c !== 0) return c;
        }
        return 0;
      });
    }
    const offset = s.offset ? Number(evaluate(s.offset, {}, params)) : 0;
    const limit = s.limit ? Number(evaluate(s.limit, {}, params)) : Infinity;
    rows = rows.slice(offset, offset + limit);

    const visible = t.columns.map((c) => c.name);
    const columns: string[] = [];
    const getters: ((r: Row) => Value)[] = [];
    for (const c of s.columns) {
      if (c.expr === "*") {
        for (const name of visible) { columns.push(name); getters.push((r) => r[name] ?? null); }
      } else {
        const e = c.expr;
        checkColumns(t, e);
        columns.push(c.alias ?? "?column?");
        getters.push((r) => evaluate(e, r, params));
      }
    }
    return { command: "SELECT", columns, rows: rows.map((r) => getters.map((g) => g(r))), rowCount: rows.length, access };
  }

  // ---- writes ----

  private keyOf(t: TableDef, row: Row): string {
    if (t.primaryKey.length === 0) return rowKey(t.name, encodeKey([row[ROWID] as string]));
    return rowKey(t.name, encodeKey(t.primaryKey.map((k) => row[k] as KeyValue)));
  }

  private async insert(s: Extract<Statement, { kind: "insert" }>, params: Value[]): Promise<QueryResult> {
    const t = await this.table(s.table);
    const cols = s.columns ?? t.columns.map((c) => c.name);
    for (const c of cols) if (!t.columns.some((d) => d.name === c)) throw unknownColumn(c, t);
    const batch: { key: string; value: Row }[] = [];
    const seen = new Set<string>();
    for (const exprs of s.rows) {
      if (exprs.length !== cols.length) throw new SqlError("INSERT has a different number of values than columns", "42601");
      const row: Row = {};
      for (const c of t.columns) row[c.name] = null;
      cols.forEach((c, i) => (row[c] = evaluate(exprs[i], {}, params)));
      const clean = this.validate(t, row);
      if (t.primaryKey.length === 0) clean[ROWID] = crypto.randomUUID();
      const key = this.keyOf(t, clean);
      if (seen.has(key) || (t.primaryKey.length > 0 && (await this.engine.get(key)))) {
        throw new SqlError(`duplicate key value violates unique constraint "${t.name}_pkey"`, "23505");
      }
      seen.add(key);
      batch.push({ key, value: clean });
    }
    await this.engine.write(batch);
    return this.writeResult("INSERT 0", batch.map((b) => b.value), s.returning, t);
  }

  private async update(s: Extract<Statement, { kind: "update" }>, params: Value[]): Promise<QueryResult> {
    const t = await this.table(s.table);
    for (const a of s.set) if (!t.columns.some((c) => c.name === a.column)) throw unknownColumn(a.column, t);
    const { rows, access } = await this.matching(t, s.where, params);
    const batch: { key: string; value: Row | null }[] = [];
    const out: Row[] = [];
    const newKeys = new Set<string>();
    for (const [oldKey, row] of rows) {
      const next: Row = { ...row };
      for (const a of s.set) next[a.column] = evaluate(a.expr, row, params);
      const clean = this.validate(t, next);
      if (row[ROWID] !== undefined) clean[ROWID] = row[ROWID];
      const newKey = this.keyOf(t, clean);
      if (newKey !== oldKey) {
        const movedAway = rows.some(([k]) => k === newKey);
        if (newKeys.has(newKey) || (!movedAway && (await this.engine.get(newKey)))) {
          throw new SqlError(`duplicate key value violates unique constraint "${t.name}_pkey"`, "23505");
        }
        batch.push({ key: oldKey, value: null });
      }
      newKeys.add(newKey);
      batch.push({ key: newKey, value: clean });
      out.push(clean);
    }
    // Deletes of moved keys must not clobber rows written to the same key in this batch.
    const ordered = [...batch.filter((b) => b.value === null && !newKeys.has(b.key)), ...batch.filter((b) => b.value !== null)];
    if (ordered.length) await this.engine.write(ordered);
    return { ...this.writeResult("UPDATE", out, s.returning, t), access };
  }

  private async del(s: Extract<Statement, { kind: "delete" }>, params: Value[]): Promise<QueryResult> {
    const t = await this.table(s.table);
    const { rows, access } = await this.matching(t, s.where, params);
    if (rows.length) await this.engine.write(rows.map(([key]) => ({ key, value: null })));
    return { ...this.writeResult("DELETE", rows.map(([, r]) => r), s.returning, t), access };
  }

  private writeResult(command: string, rows: Row[], returning: string[] | null, t: TableDef): QueryResult {
    const tag = `${command} ${rows.length}`;
    if (!returning) return { command: tag, columns: [], rows: [], rowCount: rows.length };
    const cols = returning[0] === "*" ? t.columns.map((c) => c.name) : returning;
    for (const c of cols) if (!t.columns.some((d) => d.name === c)) throw unknownColumn(c, t);
    return { command: tag, columns: cols, rows: rows.map((r) => cols.map((c) => r[c] ?? null)), rowCount: rows.length };
  }

  private validate(t: TableDef, row: Row): Row {
    const out: Row = {};
    for (const c of t.columns) {
      const v = coerce(row[c.name] ?? null, c.type, c.name);
      if (v === null && c.notNull) throw new SqlError(`null value in column "${c.name}" violates not-null constraint`, "23502");
      out[c.name] = v;
    }
    return out;
  }
}

function unknownColumn(c: string, t: TableDef) {
  return new SqlError(`column "${c}" of relation "${t.name}" does not exist`, "42703");
}

function checkColumns(t: TableDef, e: Expr) {
  switch (e.kind) {
    case "col":
      if (!t.columns.some((c) => c.name === e.name)) throw new SqlError(`column "${e.name}" does not exist`, "42703");
      return;
    case "unary": return checkColumns(t, e.expr);
    case "isnull": return checkColumns(t, e.expr);
    case "binary": checkColumns(t, e.left); checkColumns(t, e.right); return;
  }
}

/** If WHERE is a conjunction that fixes every PK column to a constant, return the encoded key. */
function pointKeys(t: TableDef, where: Expr | null, params: Value[]): string[] | null {
  if (!where || t.primaryKey.length === 0) return null;
  const conj: Expr[] = [];
  const flatten = (e: Expr): void => {
    if (e.kind === "binary" && e.op === "and") {
      flatten(e.left);
      flatten(e.right);
    } else conj.push(e);
  };
  flatten(where);
  const values: KeyValue[] = [];
  for (const k of t.primaryKey) {
    const col = t.columns.find((c) => c.name === k)!;
    let found: Value | undefined;
    for (const e of conj) {
      if (e.kind !== "binary" || e.op !== "=") continue;
      const [c, v] = e.left.kind === "col" ? [e.left, e.right] : [e.right, e.left];
      if (c.kind === "col" && c.name === k && (v.kind === "lit" || v.kind === "param")) {
        found = evaluate(v, {}, params);
        break;
      }
    }
    if (found === undefined) return null;
    if (found === null) return []; // pk = NULL matches nothing
    try {
      values.push(coerce(found, col.type, k) as KeyValue);
    } catch {
      return null; // let the scan path report a proper comparison
    }
  }
  return [encodeKey(values)];
}

// ---- values ----

const UUID_RE = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

export function coerce(v: Value, type: ColumnType, col: string): Value {
  if (v === null) return null;
  const bad = () => new SqlError(`invalid input for column "${col}" of type ${type}: ${JSON.stringify(v)}`, "22P02");
  switch (type) {
    case "int": {
      const n = typeof v === "number" ? v : typeof v === "string" && /^\s*-?\d+\s*$/.test(v) ? Number(v) : NaN;
      if (!Number.isInteger(n)) throw bad();
      if (!Number.isSafeInteger(n)) throw new SqlError(`integer out of supported range (±2^53) for column "${col}"`, "22003");
      return n;
    }
    case "float": {
      const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
      if (Number.isNaN(n)) throw bad();
      return n;
    }
    case "text":
      return String(v);
    case "bool":
      if (typeof v === "boolean") return v;
      if (typeof v === "string") {
        const s = v.trim().toLowerCase();
        if (["t", "true", "yes", "on", "1"].includes(s)) return true;
        if (["f", "false", "no", "off", "0"].includes(s)) return false;
      }
      throw bad();
    case "uuid": {
      if (typeof v !== "string" || !UUID_RE.test(v.trim())) throw bad();
      const h = v.trim().replace(/-/g, "").toLowerCase();
      return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
    }
    case "timestamp": {
      const d = new Date(typeof v === "number" ? v : String(v));
      if (Number.isNaN(d.getTime())) throw bad();
      return d.toISOString();
    }
    case "json":
      if (typeof v === "string") {
        try { JSON.parse(v); } catch { throw bad(); }
        return v;
      }
      return JSON.stringify(v);
  }
}

function evaluate(e: Expr, row: Row, params: Value[]): Value {
  switch (e.kind) {
    case "lit": return e.value;
    case "param": {
      if (e.index < 1 || e.index > params.length) throw new SqlError(`there is no parameter $${e.index}`, "42P02");
      return params[e.index - 1];
    }
    case "col": {
      if (!(e.name in row)) throw new SqlError(`column "${e.name}" does not exist`, "42703");
      return row[e.name];
    }
    case "isnull": {
      const isNull = evaluate(e.expr, row, params) === null;
      return e.negated ? !isNull : isNull;
    }
    case "unary": {
      const v = evaluate(e.expr, row, params);
      if (v === null) return null;
      return e.op === "not" ? !truthy(v) : -Number(v);
    }
    case "binary": {
      if (e.op === "and") {
        const l = evaluate(e.left, row, params);
        if (l === false) return false;
        const r = evaluate(e.right, row, params);
        if (r === false) return false;
        return l === null || r === null ? null : true;
      }
      if (e.op === "or") {
        const l = evaluate(e.left, row, params);
        if (l === true) return true;
        const r = evaluate(e.right, row, params);
        if (r === true) return true;
        return l === null || r === null ? null : false;
      }
      const l = evaluate(e.left, row, params);
      const r = evaluate(e.right, row, params);
      if (l === null || r === null) return null;
      switch (e.op) {
        case "||": return String(l) + String(r);
        case "+": return Number(l) + Number(r);
        case "-": return Number(l) - Number(r);
        case "*": return Number(l) * Number(r);
        case "/": {
          if (Number(r) === 0) throw new SqlError("division by zero", "22012");
          const q = Number(l) / Number(r);
          return Number.isInteger(l) && Number.isInteger(r) ? Math.trunc(q) : q;
        }
      }
      const c = compare(l, r);
      switch (e.op) {
        case "=": return c === 0;
        case "<>": return c !== 0;
        case "<": return c < 0;
        case "<=": return c <= 0;
        case ">": return c > 0;
        case ">=": return c >= 0;
      }
    }
  }
  throw new Error("unreachable");
}

function truthy(v: Value): boolean {
  if (typeof v === "boolean") return v;
  throw new SqlError(`argument of NOT/WHERE must be type boolean, not ${typeof v}`, "42804");
}

function compare(a: Exclude<Value, null>, b: Exclude<Value, null>): number {
  // Numeric strings compare as numbers against numbers (e.g. id = '5' on an int column).
  if (typeof a === "number" && typeof b === "string" && b.trim() !== "" && !Number.isNaN(Number(b))) b = Number(b);
  if (typeof b === "number" && typeof a === "string" && a.trim() !== "" && !Number.isNaN(Number(a))) a = Number(a);
  if (typeof a === "string" && typeof b === "string" && UUID_RE.test(a) && UUID_RE.test(b)) {
    a = a.replace(/-/g, "").toLowerCase();
    b = b.replace(/-/g, "").toLowerCase();
  }
  if (typeof a !== typeof b) {
    throw new SqlError(`operator does not exist: ${typeof a} = ${typeof b}`, "42883");
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Postgres default: NULLS LAST for ASC, NULLS FIRST for DESC. */
function compareForSort(a: Value, b: Value, desc: boolean): number {
  if (a === null || b === null) {
    if (a === b) return 0;
    return a === null ? (desc ? -1 : 1) : desc ? 1 : -1;
  }
  const c = compare(a, b);
  return desc ? -c : c;
}
