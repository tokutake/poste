import type { Value } from "../engine/types";

export type Expr =
  | { kind: "lit"; value: Value }
  | { kind: "param"; index: number }
  | { kind: "col"; name: string }
  | { kind: "unary"; op: "not" | "neg"; expr: Expr }
  | { kind: "binary"; op: BinaryOp; left: Expr; right: Expr }
  | { kind: "isnull"; expr: Expr; negated: boolean };

export type BinaryOp = "and" | "or" | "=" | "<>" | "<" | "<=" | ">" | ">=" | "+" | "-" | "*" | "/" | "||";

export interface ColumnDef {
  name: string;
  type: ColumnType;
  notNull: boolean;
}

export type ColumnType = "int" | "float" | "text" | "bool" | "uuid" | "timestamp" | "json";

export type Statement =
  | { kind: "create"; table: string; ifNotExists: boolean; columns: ColumnDef[]; primaryKey: string[] }
  | { kind: "drop"; table: string; ifExists: boolean }
  | { kind: "insert"; table: string; columns: string[] | null; rows: Expr[][]; returning: string[] | null }
  | {
      kind: "select";
      table: string | null;
      columns: { expr: Expr | "*"; alias?: string }[];
      where: Expr | null;
      orderBy: { expr: Expr; desc: boolean }[];
      limit: Expr | null;
      offset: Expr | null;
      count: boolean;
    }
  | { kind: "update"; table: string; set: { column: string; expr: Expr }[]; where: Expr | null; returning: string[] | null }
  | { kind: "delete"; table: string; where: Expr | null; returning: string[] | null }
  | { kind: "begin" | "commit" | "rollback" };
