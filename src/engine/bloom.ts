/** Small bloom filter so point lookups and PK-uniqueness checks skip segments without a GET. */
export class Bloom {
  constructor(readonly bits: Uint8Array, readonly k: number) {}

  static forCount(n: number, bitsPerKey = 10): Bloom {
    const m = Math.max(64, Math.ceil(n * bitsPerKey));
    const k = Math.max(1, Math.round(bitsPerKey * Math.LN2));
    return new Bloom(new Uint8Array(Math.ceil(m / 8)), k);
  }

  private positions(key: string): number[] {
    const m = this.bits.length * 8;
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    for (let i = 0; i < key.length; i++) {
      const c = key.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ c, 0x5bd1e995) >>> 0;
    }
    h2 |= 1;
    const out: number[] = [];
    for (let i = 0; i < this.k; i++) out.push(((h1 + Math.imul(i, h2)) >>> 0) % m);
    return out;
  }

  add(key: string) {
    for (const p of this.positions(key)) this.bits[p >> 3] |= 1 << (p & 7);
  }

  mayContain(key: string): boolean {
    return this.positions(key).every((p) => (this.bits[p >> 3] & (1 << (p & 7))) !== 0);
  }

  toBase64(): string {
    let s = "";
    for (const b of this.bits) s += String.fromCharCode(b);
    return btoa(s);
  }

  static fromBase64(b64: string, k: number): Bloom {
    const s = atob(b64);
    const bits = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) bits[i] = s.charCodeAt(i);
    return new Bloom(bits, k);
  }
}
