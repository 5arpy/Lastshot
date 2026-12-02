/**
 * Fonts attached inside an MKV (fansub and donghua files usually carry the fonts
 * their .ass styles use). They are read by byte range, named from their own
 * `name` table and loaded with FontFace for the video that is open only: nothing
 * is installed, and they are dropped when the video changes.
 */
import { assetUrl, lastshot } from "../lib/bridge";

export interface FontNames {
  families: string[];
  weight: number;
  italic: boolean;
}

function decode(d: DataView, at: number, len: number, utf16: boolean): string {
  let s = "";
  if (utf16) for (let i = 0; i + 1 < len; i += 2) s += String.fromCharCode(d.getUint16(at + i));
  else for (let i = 0; i < len; i++) s += String.fromCharCode(d.getUint8(at + i));
  return s;
}

/** Family names (name ids 1 and 16), weight and slant of a TrueType / OpenType font (first font of a collection). */
export function parseFontNames(buf: ArrayBuffer): FontNames | null {
  try {
    const d = new DataView(buf);
    let base = 0;
    if (d.getUint32(0) === 0x74746366) base = d.getUint32(12); // 'ttcf'
    const n = d.getUint16(base + 4);
    const tables = new Map<string, { off: number; len: number }>();
    for (let i = 0; i < n; i++) {
      const r = base + 12 + i * 16;
      tables.set(String.fromCharCode(d.getUint8(r), d.getUint8(r + 1), d.getUint8(r + 2), d.getUint8(r + 3)), { off: d.getUint32(r + 8), len: d.getUint32(r + 12) });
    }
    const nt = tables.get("name");
    if (!nt) return null;
    const count = d.getUint16(nt.off + 2);
    const strings = nt.off + d.getUint16(nt.off + 4);
    const got = new Map<number, string>();
    for (let i = 0; i < count; i++) {
      const r = nt.off + 6 + i * 12;
      const platform = d.getUint16(r);
      const id = d.getUint16(r + 6);
      if (![1, 2, 16, 17].includes(id)) continue;
      const text = decode(d, strings + d.getUint16(r + 10), d.getUint16(r + 8), platform === 3 || platform === 0);
      if (text && (platform === 3 || !got.has(id))) got.set(id, text);
    }
    const families = [...new Set([got.get(16), got.get(1)].filter((x): x is string => !!x))];
    if (!families.length) return null;
    const sub = (got.get(17) ?? got.get(2) ?? "").toLowerCase();
    let weight = /bold|black|heavy/.test(sub) ? 700 : 400;
    const os2 = tables.get("OS/2");
    if (os2 && os2.len >= 6) {
      const w = d.getUint16(os2.off + 4);
      if (w >= 100 && w <= 900) weight = w;
    }
    return { families, weight, italic: /italic|oblique/.test(sub) };
  } catch {
    return null;
  }
}

let current: FontFace[] = [];
let currentFor = "";

/** Drops the fonts of the previous video. */
export function dropAttachedFonts(): void {
  for (const f of current) {
    try {
      document.fonts.delete(f);
    } catch {
      /* none */
    }
  }
  current = [];
  currentFor = "";
}

/** Loads the fonts attached to `path`; resolves true when any were added. */
export async function loadAttachedFonts(path: string): Promise<boolean> {
  if (currentFor === path) return false;
  dropAttachedFonts();
  currentFor = path;
  const list = await lastshot.embeddedFonts(path).catch(() => []);
  const url = assetUrl(path);
  if (!list.length || !url || typeof FontFace === "undefined") return false;
  let total = 0;
  let any = false;
  for (const f of list) {
    if (currentFor !== path || total + f.len > 96 << 20) break;
    try {
      const res = await fetch(url, { headers: { Range: `bytes=${f.offset}-${f.offset + f.len - 1}` } });
      const buf = await res.arrayBuffer();
      if (buf.byteLength !== f.len) continue;
      total += f.len;
      const names = parseFontNames(buf);
      if (!names) continue;
      for (const family of names.families) {
        const face = new FontFace(family, buf.slice(0), { weight: String(names.weight), style: names.italic ? "italic" : "normal" });
        await face.load();
        if (currentFor !== path) return any;
        document.fonts.add(face);
        current.push(face);
        any = true;
      }
    } catch {
      /* a font that will not load: the installed ones are used */
    }
  }
  return any;
}
