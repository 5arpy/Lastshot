import { describe, expect, it } from "vitest";
import { GifBuilder, lzwBlocks, medianCut, toBase64 } from "./gif";

/** A reference decoder, only for the tests: reads back what the encoder wrote. */
function unblock(b: number[]): number[] {
  const out: number[] = [];
  let i = 0;
  while (b[i]) {
    out.push(...b.slice(i + 1, i + 1 + b[i]));
    i += 1 + b[i];
  }
  return out;
}
function lzwDecode(bytes: number[], min: number, want: number): number[] {
  const CLEAR = 1 << min;
  const EOI = CLEAR + 1;
  let size = min + 1;
  let table: number[][] = [];
  const reset = () => {
    table = [];
    for (let i = 0; i < CLEAR; i++) table[i] = [i];
    table[CLEAR] = [];
    table[EOI] = [];
    size = min + 1;
  };
  reset();
  const out: number[] = [];
  let bit = 0;
  let prev: number[] | null = null;
  while (out.length < want) {
    let code = 0;
    for (let k = 0; k < size; k++) code |= ((bytes[(bit + k) >> 3] >> ((bit + k) & 7)) & 1) << k;
    bit += size;
    if (code === CLEAR) {
      reset();
      prev = null;
      continue;
    }
    if (code === EOI) break;
    let entry: number[];
    if (code < table.length) entry = table[code];
    else if (prev) entry = [...prev, prev[0]];
    else throw new Error("bad first code");
    out.push(...entry);
    if (prev && table.length < 4096) table.push([...prev, entry[0]]);
    if (table.length === 1 << size && size < 12) size++;
    prev = entry;
  }
  return out;
}

describe("lzw", () => {
  const round = (data: Uint8Array) => lzwDecode(unblock(lzwBlocks(data)), 8, data.length);
  it("round-trips short runs and a flat picture", () => {
    expect(round(Uint8Array.from([1, 2, 3, 1, 2, 3, 1, 2, 3, 4]))).toEqual([1, 2, 3, 1, 2, 3, 1, 2, 3, 4]);
    const flat = new Uint8Array(5000).fill(7);
    expect(round(flat)).toEqual(Array.from(flat));
  });
  it("round-trips noise big enough to fill the code table more than once", () => {
    let s = 12345;
    const noise = new Uint8Array(60_000).map(() => ((s = (s * 1103515245 + 12345) & 0x7fffffff), (s >> 16) & 255));
    expect(round(noise)).toEqual(Array.from(noise));
  });
  it("round-trips a gradient (many different codes)", () => {
    const g = new Uint8Array(40_000).map((_, i) => ((i >> 4) + (i % 7)) & 255);
    expect(round(g)).toEqual(Array.from(g));
  });
});

describe("GifBuilder", () => {
  const W = 40;
  const H = 30;
  const frame = (f: number) => {
    const px = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        const inBox = x >= f * 4 && x < f * 4 + 8 && y > 10 && y < 20;
        px[i] = inBox ? 255 : 20;
        px[i + 1] = inBox ? 200 : 20 + y;
        px[i + 2] = inBox ? 0 : 60;
        px[i + 3] = 255;
      }
    return px;
  };
  const build = () => {
    const g = new GifBuilder(W, H);
    for (let f = 0; f < 6; f++) g.add(frame(f), f / 10);
    return g.finish(0.6);
  };
  it("writes a GIF89a that ends with the trailer and loops forever", () => {
    const b = build();
    expect(String.fromCharCode(...b.slice(0, 6))).toBe("GIF89a");
    expect(b[6] | (b[7] << 8)).toBe(W);
    expect(b[8] | (b[9] << 8)).toBe(H);
    expect(b[b.length - 1]).toBe(0x3b);
    expect(String.fromCharCode(...b.slice(0, 800))).toContain("NETSCAPE2.0");
  });
  it("later frames hold only what changed", () => {
    const b = build();
    const first = (() => {
      const one = new GifBuilder(W, H);
      one.add(frame(0), 0);
      return one.finish(0.1).length;
    })();
    // Six frames of a small moving box cost far less than six full frames.
    expect(b.length).toBeLessThan(first * 3);
  });
  it("an unchanged frame lengthens the one before instead of being written", () => {
    const g = new GifBuilder(W, H);
    g.add(frame(0), 0);
    g.add(frame(0), 0.1);
    g.add(frame(0), 0.2);
    const same = g.finish(0.3);
    const one = new GifBuilder(W, H);
    one.add(frame(0), 0);
    const single = one.finish(0.3);
    expect(same.length).toBe(single.length);
  });
  it("base64 survives a big file", () => {
    const big = new Uint8Array(300_000).map((_, i) => i & 255);
    expect(Buffer.from(toBase64(big), "base64").equals(Buffer.from(big))).toBe(true);
  });
  it("median cut keeps a few colours apart", () => {
    const h = new Uint32Array(32768);
    h[(31 << 10) | 0 | 0] = 100; // red
    h[31] = 100; // blue
    const pal = medianCut(h, 255);
    expect(pal.length).toBe(6);
  });
});
