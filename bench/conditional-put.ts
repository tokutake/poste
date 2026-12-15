/**
 * Checks that a backend honors `If-None-Match: *` on PUT, which manifest publishing relies on
 * for fencing. Run once per target backend:
 *   BACKEND=s3 S3_ENDPOINT=... S3_BUCKET=... S3_ACCESS_KEY_ID=... S3_SECRET_ACCESS_KEY=... npx tsx bench/conditional-put.ts
 */
import { backendFromEnv } from "./backend";

const { store, name } = backendFromEnv();
const key = `poste-conditional-check/${crypto.randomUUID()}`;
const body = (s: string) => new TextEncoder().encode(s);
const first = await store.put(key, body("first"), { ifNoneMatch: true });
const second = await store.put(key, body("second"), { ifNoneMatch: true });
const value = new TextDecoder().decode((await store.get(key))!);
await store.delete(key);
const ok = first && !second && value === "first";
console.log(`${name}: first=${first} second=${second} stored=${value} -> ${ok ? "SUPPORTED" : "NOT SAFE"}`);
process.exit(ok ? 0 : 1);
