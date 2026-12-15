import type { BinaryOp, ColumnDef, ColumnType, Expr, Statement } from "./ast";

type Tok =
  | { t: "ident"; v: string; quoted: boolean }
  | { t: "num"; v: number }
  | { t: "str"; v: string }
  | { t: "param"; v: number }
  | { t: "op"; v: string }
  | { t: "eof" };

export class SqlError extends Error {
  constructor(msg: string, readonly code = "42601") {
    super(msg);
  }
}

function lex(sql: string): Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === "-" && sql[i + 1] === "-") { while (i < sql.length && sql[i] !== "\n") i++; continue; }
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(sql[i + 1] ?? ""))) {
      const m = /^[0-9]*\.?[0-9]+(e[+-]?[0-9]+)?|^[0-9]+\.?/i.exec(sql.slice(i))!;
      toks.push({ t: "num", v: Number(m[0]) });
      i += m[0].length;
      continue;
    }
    if (c === "'") {
      let s = "";
      i++;
      for (;;) {
        if (i >= sql.length) throw new SqlError("unterminated string literal");
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") { s += "'"; i += 2; continue; }
          i++;
          break;
        }
        s += sql[i++];
      }
      toks.push({ t: "str", v: s });
      continue;
    }
    if (c === '"') {
      const end = sql.indexOf('"', i + 1);
      if (end < 0) throw new SqlError("unterminated quoted identifier");
      toks.push({ t: "ident", v: sql.slice(i + 1, end), quoted: true });
      i = end + 1;
      continue;
    }
    if (c === "$" && /[0-9]/.test(sql[i + 1] ?? "")) {
      const m = /^\$([0-9]+)/.exec(sql.slice(i))!;
      toks.push({ t: "param", v: Number(m[1]) });
      i += m[0].length;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(sql.slice(i))!;
      toks.push({ t: "ident", v: m[0].toLowerCase(), quoted: false });
      i += m[0].length;
      continue;
    }
    const two = sql.slice(i, i + 2);
    if (["<=", ">=", "<>", "!=", "||", "::"].includes(two)) {
      toks.push({ t: "op", v: two === "!=" ? "<>" : two });
      i += 2;
      continue;
    }
    if ("(),;*=<>+-/.".includes(c)) { toks.push({ t: "op", v: c }); i++; continue; }
    throw new SqlError(`unexpected character '${c}'`);
  }
  toks.push({ t: "eof" });
  return toks;
}

const TYPE_MAP: Record<string, ColumnType> = {
  int: "int", integer: "int", int4: "int", int8: "int", bigint: "int", smallint: "int", int2: "int",
  serial: "int", bigserial: "int",
  float: "float", float4: "float", float8: "float", real: "float", double: "float", numeric: "float", decimal: "float",
  text: "text", varchar: "text", char: "text", character: "text",
  bool: "bool", boolean: "bool",
  uuid: "uuid",
  timestamp: "timestamp", timestamptz: "timestamp", date: "timestamp",
  json: "json", jsonb: "json",
};

/** Reserved words that end an expression or a select list (so they're not read as aliases). */
const RESERVED = new Set([
  "from", "where", "order", "limit", "offset", "and", "or", "not", "is", "null", "as", "by",
  "asc", "desc", "returning", "set", "values", "true", "false",
]);

class Parser {
  private p = 0;
  constructor(private toks: Tok[]) {}

  private peek(o = 0) { return this.toks[this.p + o]; }
  private next() { return this.toks[this.p++]; }
  private isKw(kw: string, o = 0) {
    const t = this.peek(o);
    return t.t === "ident" && !t.quoted && t.v === kw;
  }
  private acceptKw(...kws: string[]) {
    for (let i = 0; i < kws.length; i++) if (!this.isKw(kws[i], i)) return false;
    this.p += kws.length;
    return true;
  }
  private expectKw(...kws: string[]) {
    if (!this.acceptKw(...kws)) throw new SqlError(`expected ${kws.join(" ").toUpperCase()} near ${this.where()}`);
  }
  private isOp(op: string) { const t = this.peek(); return t.t === "op" && t.v === op; }
  private acceptOp(op: string) { if (this.isOp(op)) { this.p++; return true; } return false; }
  private expectOp(op: string) { if (!this.acceptOp(op)) throw new SqlError(`expected '${op}' near ${this.where()}`); }
  private where() {
    const t = this.peek();
    return t.t === "eof" ? "end of input" : `'${t.v}'`;
  }
  private ident(): string {
    const t = this.next();
    if (t.t !== "ident") throw new SqlError(`expected identifier near ${this.where()}`);
    return t.v;
  }

  statement(): Statement {
    let s: Statement;
    if (this.acceptKw("create", "table")) s = this.create();
    else if (this.acceptKw("drop", "table")) {
      const ifExists = this.acceptKw("if", "exists");
      s = { kind: "drop", table: this.ident(), ifExists };
    } else if (this.acceptKw("insert", "into")) s = this.insert();
    else if (this.acceptKw("select")) s = this.select();
    else if (this.acceptKw("update")) s = this.update();
    else if (this.acceptKw("delete", "from")) s = this.del();
    else if (this.acceptKw("begin") || this.acceptKw("start", "transaction")) { this.acceptKw("transaction"); s = { kind: "begin" }; }
    else if (this.acceptKw("commit") || this.acceptKw("end")) s = { kind: "commit" };
    else if (this.acceptKw("rollback")) s = { kind: "rollback" };
    else throw new SqlError(`unsupported statement near ${this.where()}`);
    this.acceptOp(";");
    if (this.peek().t !== "eof") throw new SqlError(`unexpected ${this.where()} after statement`);
    return s;
  }

  private create(): Statement {
    const ifNotExists = this.acceptKw("if", "not", "exists");
    const table = this.ident();
    this.expectOp("(");
    const columns: ColumnDef[] = [];
    let primaryKey: string[] = [];
    do {
      if (this.acceptKw("primary", "key")) {
        this.expectOp("(");
        primaryKey = [this.ident()];
        while (this.acceptOp(",")) primaryKey.push(this.ident());
        this.expectOp(")");
        continue;
      }
      const name = this.ident();
      const typeName = this.ident();
      if (typeName === "double") this.acceptKw("precision");
      if ((typeName === "character" || typeName === "char") && this.isKw("varying")) this.next();
      if (typeName === "timestamp" && (this.acceptKw("with", "time", "zone") || this.acceptKw("without", "time", "zone"))) {}
      const type = TYPE_MAP[typeName];
      if (!type) throw new SqlError(`type "${typeName}" is not supported`, "42704");
      if (this.acceptOp("(")) { // varchar(n), numeric(p,s): accepted, not enforced
        do this.next(); while (this.acceptOp(","));
        this.expectOp(")");
      }
      let notNull = false;
      for (;;) {
        if (this.acceptKw("primary", "key")) { primaryKey = [name]; notNull = true; }
        else if (this.acceptKw("not", "null")) notNull = true;
        else if (this.acceptKw("null")) {}
        else break;
      }
      columns.push({ name, type, notNull });
    } while (this.acceptOp(","));
    this.expectOp(")");
    return { kind: "create", table, ifNotExists, columns, primaryKey };
  }

  private returning(): string[] | null {
    if (!this.acceptKw("returning")) return null;
    if (this.acceptOp("*")) return ["*"];
    const cols = [this.ident()];
    while (this.acceptOp(",")) cols.push(this.ident());
    return cols;
  }

  private insert(): Statement {
    const table = this.ident();
    let columns: string[] | null = null;
    if (this.acceptOp("(")) {
      columns = [this.ident()];
      while (this.acceptOp(",")) columns.push(this.ident());
      this.expectOp(")");
    }
    this.expectKw("values");
    const rows: Expr[][] = [];
    do {
      this.expectOp("(");
      const row = [this.expr()];
      while (this.acceptOp(",")) row.push(this.expr());
      this.expectOp(")");
      rows.push(row);
    } while (this.acceptOp(","));
    return { kind: "insert", table, columns, rows, returning: this.returning() };
  }

  private select(): Statement {
    const columns: { expr: Expr | "*"; alias?: string }[] = [];
    let count = false;
    do {
      if (this.acceptOp("*")) { columns.push({ expr: "*" }); continue; }
      if (this.isKw("count") && this.peek(1).t === "op" && (this.peek(1) as { v: string }).v === "(") {
        this.p += 2;
        this.expectOp("*");
        this.expectOp(")");
        count = true;
        const alias = this.alias();
        columns.push({ expr: { kind: "lit", value: null }, alias: alias ?? "count" });
        continue;
      }
      const expr = this.expr();
      const alias = this.alias();
      columns.push({ expr, alias: alias ?? (expr.kind === "col" ? expr.name : "?column?") });
    } while (this.acceptOp(","));
    let table: string | null = null;
    if (this.acceptKw("from")) table = this.ident();
    const where = this.acceptKw("where") ? this.expr() : null;
    const orderBy: { expr: Expr; desc: boolean }[] = [];
    if (this.acceptKw("order", "by")) {
      do {
        const expr = this.expr();
        const desc = this.acceptKw("desc");
        if (!desc) this.acceptKw("asc");
        orderBy.push({ expr, desc });
      } while (this.acceptOp(","));
    }
    let limit: Expr | null = null;
    let offset: Expr | null = null;
    for (;;) {
      if (this.acceptKw("limit")) limit = this.expr();
      else if (this.acceptKw("offset")) offset = this.expr();
      else break;
    }
    if (count && columns.length !== 1) throw new SqlError("count(*) must be the only select item", "0A000");
    return { kind: "select", table, columns, where, orderBy, limit, offset, count };
  }

  private alias(): string | undefined {
    if (this.acceptKw("as")) return this.ident();
    const t = this.peek();
    if (t.t === "ident" && (t.quoted || !RESERVED.has(t.v))) { this.p++; return t.v; }
    return undefined;
  }

  private update(): Statement {
    const table = this.ident();
    this.expectKw("set");
    const set: { column: string; expr: Expr }[] = [];
    do {
      const column = this.ident();
      this.expectOp("=");
      set.push({ column, expr: this.expr() });
    } while (this.acceptOp(","));
    const where = this.acceptKw("where") ? this.expr() : null;
    return { kind: "update", table, set, where, returning: this.returning() };
  }

  private del(): Statement {
    const table = this.ident();
    const where = this.acceptKw("where") ? this.expr() : null;
    return { kind: "delete", table, where, returning: this.returning() };
  }

  // Precedence: OR < AND < NOT < comparison/IS < + - || < * / < unary < primary
  expr(): Expr { return this.or(); }
  private or(): Expr {
    let l = this.and();
    while (this.acceptKw("or")) l = { kind: "binary", op: "or", left: l, right: this.and() };
    return l;
  }
  private and(): Expr {
    let l = this.not();
    while (this.acceptKw("and")) l = { kind: "binary", op: "and", left: l, right: this.not() };
    return l;
  }
  private not(): Expr {
    if (this.acceptKw("not")) return { kind: "unary", op: "not", expr: this.not() };
    return this.cmp();
  }
  private cmp(): Expr {
    const l = this.add();
    if (this.acceptKw("is")) {
      const negated = this.acceptKw("not");
      this.expectKw("null");
      return { kind: "isnull", expr: l, negated };
    }
    const t = this.peek();
    if (t.t === "op" && ["=", "<>", "<", "<=", ">", ">="].includes(t.v)) {
      this.p++;
      return { kind: "binary", op: t.v as BinaryOp, left: l, right: this.add() };
    }
    return l;
  }
  private add(): Expr {
    let l = this.mul();
    for (;;) {
      const t = this.peek();
      if (t.t === "op" && (t.v === "+" || t.v === "-" || t.v === "||")) {
        this.p++;
        l = { kind: "binary", op: t.v, left: l, right: this.mul() };
      } else return l;
    }
  }
  private mul(): Expr {
    let l = this.unary();
    for (;;) {
      const t = this.peek();
      if (t.t === "op" && (t.v === "*" || t.v === "/")) {
        this.p++;
        l = { kind: "binary", op: t.v, left: l, right: this.unary() };
      } else return l;
    }
  }
  private unary(): Expr {
    if (this.acceptOp("-")) return { kind: "unary", op: "neg", expr: this.unary() };
    const e = this.primary();
    // Casts like '…'::uuid are accepted and ignored; values are coerced to the column type on write.
    while (this.acceptOp("::")) this.ident();
    return e;
  }
  private primary(): Expr {
    const t = this.next();
    if (t.t === "num") return { kind: "lit", value: t.v };
    if (t.t === "str") return { kind: "lit", value: t.v };
    if (t.t === "param") return { kind: "param", index: t.v };
    if (t.t === "op" && t.v === "(") {
      const e = this.expr();
      this.expectOp(")");
      return e;
    }
    if (t.t === "ident") {
      if (!t.quoted) {
        if (t.v === "null") return { kind: "lit", value: null };
        if (t.v === "true") return { kind: "lit", value: true };
        if (t.v === "false") return { kind: "lit", value: false };
      }
      if (this.isOp(".")) { this.p++; return { kind: "col", name: this.ident() }; } // t.col
      return { kind: "col", name: t.v };
    }
    this.p--;
    throw new SqlError(`syntax error near ${this.where()}`);
  }
}

export function parse(sql: string): Statement {
  return new Parser(lex(sql)).statement();
}
