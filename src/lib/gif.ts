/**
 * A small GIF encoder (no library, no Rust: the free exe stays small).
 *
 * - One global palette of up to 255 colours (median cut over a 5-5-5 colour
 *   histogram of every frame), index 255 is "unchanged".
 * - Frames are stored 15-bit (2 bytes a pixel), so a 15 s clip at 480 px is ~60 MB, not ~120 MB.
 * - Each frame after the first keeps only the box that changed, with the
 *   unchanged pixels transparent: game footage with a still HUD and a still map
 *   shrinks to a fraction. A frame that did not change at all just lengthens
 *   the one before.
 * - Plain LZW with the usual 12-bit code table, cleared when full.
 *
 * `GifBuilder` takes frames one at a time (they come from a video as it is
 * seeked), so the caller can show progress and stop.
 */

export interface GifOptions {
  /** 0 = loop forever (the default for chats). */
  loops?: number;
}

/** 15-bit colour of an RGBA pixel run (5 bits each of r, g, b; alpha ignored: frames are opaque). */
export function pack555(rgba: ArrayLike<number>, w: number, h: number): Uint16Array {
  const out = new Uint16Array(w * h);
  for (let i = 0, j = 0; i < out.length; i++, j += 4) out[i] = ((rgba[j] >> 3) << 10) | ((rgba[j + 1] >> 3) << 5) | (rgba[j + 2] >> 3);
  return out;
}

const TRANSPARENT = 255;

/** The up-to-255-colour palette (r, g, b triples) for a 32768-entry colour histogram, by median cut. */
export function medianCut(hist: Uint32Array, max = 255): Uint8Array {
  interface Box {
    colors: number[];
    count: number;
  }
  const all: number[] = [];
  let total = 0;
  for (let c = 0; c < 32768; c++) if (hist[c]) (all.push(c), (total += hist[c]));
  if (!all.length) return new Uint8Array(3);
  const ch = (c: number, k: number) => (k === 0 ? c >> 10 : k === 1 ? (c >> 5) & 31 : c & 31);
  const boxes: Box[] = [{ colors: all, count: total }];
  while (boxes.length < max) {
    // Split the box with the most pixels that still has more than one colour.
    let bi = -1;
    for (let i = 0; i < boxes.length; i++) if (boxes[i].colors.length > 1 && (bi < 0 || boxes[i].count > boxes[bi].count)) bi = i;
    if (bi < 0) break;
    const b = boxes[bi];
    let bestK = 0;
    let bestRange = -1;
    for (let k = 0; k < 3; k++) {
      let lo = 31;
      let hi = 0;
      for (const c of b.colors) {
        const v = ch(c, k);
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
      // Green is weighted a little: the eye sees it best.
      const r = (hi - lo) * (k === 1 ? 1.2 : k === 0 ? 1 : 0.8);
      if (r > bestRange) ((bestRange = r), (bestK = k));
    }
    b.colors.sort((x, y) => ch(x, bestK) - ch(y, bestK));
    // Split where half of the pixels are on each side.
    let acc = 0;
    let cut = 1;
    for (let i = 0; i < b.colors.length - 1; i++) {
      acc += hist[b.colors[i]];
      cut = i + 1;
      if (acc * 2 >= b.count) break;
    }
    const a = b.colors.slice(0, cut);
    const z = b.colors.slice(cut);
    const ca = a.reduce((s, c) => s + hist[c], 0);
    boxes.splice(bi, 1, { colors: a, count: ca }, { colors: z, count: b.count - ca });
  }
  const pal = new Uint8Array(boxes.length * 3);
  boxes.forEach((b, i) => {
    let r = 0;
    let g = 0;
    let bl = 0;
    for (const c of b.colors) {
      const n = hist[c];
      r += (c >> 10) * n;
      g += ((c >> 5) & 31) * n;
      bl += (c & 31) * n;
    }
    const e = (v: number) => Math.min(255, Math.round(((v / b.count) * 255) / 31));
    pal[i * 3] = e(r);
    pal[i * 3 + 1] = e(g);
    pal[i * 3 + 2] = e(bl);
  });
  return pal;
}

/** For each of the 32768 colours, the nearest palette entry. */
export function nearestTable(pal: Uint8Array): Uint8Array {
  const n = pal.length / 3;
  const lut = new Uint8Array(32768);
  for (let c = 0; c < 32768; c++) {
    const r = (((c >> 10) * 255) / 31) | 0;
    const g = ((((c >> 5) & 31) * 255) / 31) | 0;
    const b = (((c & 31) * 255) / 31) | 0;
    let best = 0;
    let bd = Infinity;
    for (let i = 0; i < n; i++) {
      const dr = r - pal[i * 3];
      const dg = g - pal[i * 3 + 1];
      const db = b - pal[i * 3 + 2];
      const d = dr * dr * 3 + dg * dg * 4 + db * db * 2;
      if (d < bd) {
        bd = d;
        best = i;
        if (d === 0) break;
      }
    }
    lut[c] = best;
  }
  return lut;
}

/** LZW-compresses palette indices (min code size 8) into GIF data sub-blocks. */
export function lzwBlocks(idx: Uint8Array): number[] {
  const out: number[] = [];
  const MIN = 8;
  const CLEAR = 1 << MIN;
  const EOI = CLEAR + 1;
  let size = MIN + 1;
  let next = EOI + 1;
  let dict = new Map<number, number>();
  let cur = 0;
  let curBits = 0;
  const bytes: number[] = [];
  const put = (code: number) => {
    cur |= code << curBits;
    curBits += size;
    while (curBits >= 8) {
      bytes.push(cur & 255);
      cur >>>= 8;
      curBits -= 8;
    }
  };
  put(CLEAR);
  if (!idx.length) {
    put(EOI);
  } else {
    let prefix = idx[0];
    for (let i = 1; i < idx.length; i++) {
      const k = idx[i];
      const key = (prefix << 8) | k;
      const hit = dict.get(key);
      if (hit !== undefined) {
        prefix = hit;
        continue;
      }
      put(prefix);
      if (next < 4096) {
        dict.set(key, next++);
        // The decoder adds an entry after each code but the first: its width grows one code later than ours.
        if (next - 1 >= (1 << size) && size < 12) size++;
      } else {
        put(CLEAR);
        dict = new Map();
        size = MIN + 1;
        next = EOI + 1;
      }
      prefix = k;
    }
    put(prefix);
    put(EOI);
  }
  if (curBits > 0) bytes.push(cur & 255);
  for (let i = 0; i < bytes.length; i += 255) {
    const n = Math.min(255, bytes.length - i);
    out.push(n);
    for (let j = 0; j < n; j++) out.push(bytes[i + j]);
  }
  out.push(0);
  return out;
}

interface Stored {
  /** Seconds from the first frame. */
  t: number;
  px: Uint16Array;
}

/**
 * Collects frames (15-bit), then `finish()` writes the file. The palette is
 * the median cut of everything that was added, so a fade or a scene change
 * does not wreck the colours the first frame chose.
 */
export class GifBuilder {
  readonly hist = new Uint32Array(32768);
  private frames: Stored[] = [];
  constructor(
    readonly width: number,
    readonly height: number,
    private opts: GifOptions = {},
  ) {}

  get count(): number {
    return this.frames.length;
  }

  /** Bytes the stored frames take (to stop before the page runs short). */
  get memory(): number {
    return this.frames.length * this.width * this.height * 2;
  }

  /** `t` is the frame's time in seconds from the first one. */
  add(rgba: ArrayLike<number>, t: number): void {
    const px = pack555(rgba, this.width, this.height);
    // Count every 3rd pixel: the palette does not need all of them.
    for (let i = 0; i < px.length; i += 3) this.hist[px[i]]++;
    this.frames.push({ t, px });
  }

  /** The finished file. `end` is when the last frame stops showing (seconds from the first frame). */
  finish(end: number): Uint8Array {
    const { width: W, height: H } = this;
    const pal = medianCut(this.hist, 255);
    const lut = nearestTable(pal);
    const out: number[] = [];
    const u16 = (v: number) => out.push(v & 255, (v >> 8) & 255);
    for (const ch of "GIF89a") out.push(ch.charCodeAt(0));
    u16(W);
    u16(H);
    out.push(0xf7, 0, 0);
    for (let i = 0; i < 256 * 3; i++) out.push(i < pal.length ? pal[i] : 0);
    // Loop count (0 = forever).
    out.push(0x21, 0xff, 11);
    for (const ch of "NETSCAPE2.0") out.push(ch.charCodeAt(0));
    out.push(3, 1);
    u16(this.opts.loops ?? 0);
    out.push(0);

    const frames = this.frames;
    let prev: Uint8Array | null = null;
    // Pending frame: its delay is only known once the next one that changes arrives.
    let pend: { bytes: number[]; start: number } | null = null;
    const flush = (until: number) => {
      if (!pend) return;
      // Delays in whole centiseconds, spread so the total stays true (a 15 fps loop is 7, 7, 6, ...).
      const cs = Math.max(2, Math.round(until * 100) - Math.round(pend.start * 100));
      // The delay sits at fixed offsets 4-5 of the graphic control block that starts the frame.
      pend.bytes[4] = cs & 255;
      pend.bytes[5] = (cs >> 8) & 255;
      for (const b of pend.bytes) out.push(b);
      pend = null;
    };
    for (let f = 0; f < frames.length; f++) {
      const px = frames[f].px;
      const idx = new Uint8Array(px.length);
      for (let i = 0; i < px.length; i++) idx[i] = lut[px[i]];
      let x0 = 0;
      let y0 = 0;
      let x1 = W - 1;
      let y1 = H - 1;
      let data = idx;
      if (prev) {
        x0 = W;
        y0 = H;
        x1 = -1;
        y1 = -1;
        for (let y = 0; y < H; y++) {
          for (let x = 0; x < W; x++) {
            if (idx[y * W + x] !== prev[y * W + x]) {
              if (x < x0) x0 = x;
              if (x > x1) x1 = x;
              if (y < y0) y0 = y;
              if (y > y1) y1 = y;
            }
          }
        }
        // Nothing changed: the frame before stays up a little longer.
        if (x1 < 0) continue;
        const w = x1 - x0 + 1;
        const h = y1 - y0 + 1;
        data = new Uint8Array(w * h);
        for (let y = 0; y < h; y++) {
          for (let x = 0; x < w; x++) {
            const i = (y + y0) * W + x + x0;
            data[y * w + x] = idx[i] === prev[i] ? TRANSPARENT : idx[i];
          }
        }
      }
      flush(frames[f].t);
      const w = x1 - x0 + 1;
      const h = y1 - y0 + 1;
      const b: number[] = [];
      // Graphic control: leave in place, transparent index, delay filled in by flush().
      b.push(0x21, 0xf9, 4, 0x04 | (prev ? 1 : 0), 0, 0, prev ? TRANSPARENT : 0, 0);
      b.push(0x2c, x0 & 255, x0 >> 8, y0 & 255, y0 >> 8, w & 255, w >> 8, h & 255, h >> 8, 0);
      b.push(8);
      for (const v of lzwBlocks(data)) b.push(v);
      pend = { bytes: b, start: frames[f].t };
      prev = idx;
    }
    flush(Math.max(end, (frames[frames.length - 1]?.t ?? 0) + 0.02));
    out.push(0x3b);
    return Uint8Array.from(out);
  }
}

/** base64 of bytes, in chunks (a spread of 10 MB would overflow the stack). */
export function toBase64(b: Uint8Array): string {
  let s = "";
  const CH = 0x8000;
  for (let i = 0; i < b.length; i += CH) s += String.fromCharCode(...b.subarray(i, i + CH));
  return btoa(s);
}
