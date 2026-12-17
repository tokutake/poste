/**
 * Order-preserving string encoding for primary-key values, so keys sort correctly
 * inside a shard. Shard routing (later steps) hashes these bytes.
 */
export type KeyValue = number | string | boolean;

const SEP = "\u0000\u0001";
const MAX_SAFE_DIGITS = 16;

function encodeOne(v: KeyValue): string {
  if (typeof v === "boolean") return v ? "b1" : "b0";
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v)) throw new Error(`primary key number must be a safe integer: ${v}`);
    // Negative numbers sort before positive; within negatives, -1 > -2.
    return v < 0
      ? "n" + (1e16 + v).toString().padStart(MAX_SAFE_DIGITS, "0")
      : "p" + v.toString().padStart(MAX_SAFE_DIGITS, "0");
  }
  // Escape NUL so the separator can't appear inside a component.
  return "s" + v.replace(/\u0000/g, "\u0000ÿ");
}

export function encodeKey(values: KeyValue[]): string {
  return values.map(encodeOne).join(SEP);
}

/** Storage key of a row: table name, NUL, encoded primary key. */
export function rowKey(table: string, pk: string): string {
  return `${table}\u0000${pk}`;
}

export function tablePrefix(table: string): string {
  return `${table}\u0000`;
}
