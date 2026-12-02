/**
 * ReplayGain from a file's own tags: songs of different loudness play at one level.
 * Reads the first bytes of the file: ID3v2 (mp3), Vorbis comments (flac, ogg, opus) and iTunes freeform atoms (m4a).
 * No tag, no change (the player never guesses a level).
 */

export interface GainTags {
  /** dB to add so the track reaches the ReplayGain reference level. */
  track?: number;
  album?: number;
  /** Peaks (1 = full scale), to keep a boost from clipping. */
  trackPeak?: number;
  albumPeak?: number;
}

const num = (s: string): number | undefined => {
  const m = /[-+]?\d+(?:[.,]\d+)?/.exec(s);
  if (!m) return undefined;
  const v = parseFloat(m[0].replace(",", "."));
  return Number.isFinite(v) ? v : undefined;
};

const latin = (b: Uint8Array, from: number, to: number): string => {
  let s = "";
  for (let i = from; i < to && i < b.length; i++) s += String.fromCharCode(b[i]);
  return s;
};

function put(t: GainTags, key: string, value: string): void {
  const k = key.toLowerCase();
  const v = num(value);
  if (v === undefined) return;
  if (k === "replaygain_track_gain") t.track = v;
  else if (k === "replaygain_album_gain") t.album = v;
  else if (k === "replaygain_track_peak") t.trackPeak = v;
  else if (k === "replaygain_album_peak") t.albumPeak = v;
  // Opus: Q7.8 dB against -23 LUFS; +5 dB puts it on the ReplayGain reference (-18 LUFS).
  else if (k === "r128_track_gain") t.track = v / 256 + 5;
  else if (k === "r128_album_gain") t.album = v / 256 + 5;
}

function decodeText(enc: number, b: Uint8Array): string {
  if (enc === 1 || enc === 2) {
    let le = true;
    let i = 0;
    if (enc === 1 && b.length >= 2) {
      if (b[0] === 0xff && b[1] === 0xfe) i = 2;
      else if (b[0] === 0xfe && b[1] === 0xff) (le = false), (i = 2);
    }
    if (enc === 2) le = false;
    let s = "";
    for (; i + 1 < b.length; i += 2) s += String.fromCharCode(le ? b[i] | (b[i + 1] << 8) : (b[i] << 8) | b[i + 1]);
    return s.replace(/\u0000+$/, "");
  }
  return new TextDecoder(enc === 3 ? "utf-8" : "latin1").decode(b).replace(/\u0000+$/, "");
}

/** The ReplayGain frames of an ID3v2.3 / v2.4 tag at the start of `b` (TXXX frames). */
export function parseId3(b: Uint8Array): GainTags {
  const t: GainTags = {};
  if (b.length < 10 || latin(b, 0, 3) !== "ID3") return t;
  const ver = b[3];
  if (ver < 3) return t; // v2.2 has no TXXX with these names in practice
  const size = ((b[6] & 127) << 21) | ((b[7] & 127) << 14) | ((b[8] & 127) << 7) | (b[9] & 127);
  let p = 10;
  // An extended header (rare): skip it.
  if (b[5] & 0x40) {
    const ext = ver === 4 ? ((b[10] & 127) << 21) | ((b[11] & 127) << 14) | ((b[12] & 127) << 7) | (b[13] & 127) : ((b[10] << 24) | (b[11] << 16) | (b[12] << 8) | b[13]) + 4;
    p += ext;
  }
  const end = Math.min(b.length, 10 + size);
  while (p + 10 <= end) {
    const id = latin(b, p, p + 4);
    if (!/^[A-Z0-9]{4}$/.test(id)) break;
    const len = ver === 4 ? ((b[p + 4] & 127) << 21) | ((b[p + 5] & 127) << 14) | ((b[p + 6] & 127) << 7) | (b[p + 7] & 127) : ((b[p + 4] << 24) | (b[p + 5] << 16) | (b[p + 6] << 8) | b[p + 7]) >>> 0;
    const body = b.subarray(p + 10, Math.min(end, p + 10 + len));
    if (id === "TXXX" && body.length > 2) {
      const enc = body[0];
      const wide = enc === 1 || enc === 2;
      // description, a terminator (one or two zero bytes), then the value
      let z = 1;
      if (wide) while (z + 1 < body.length && !(body[z] === 0 && body[z + 1] === 0)) z += 2;
      else while (z < body.length && body[z] !== 0) z++;
      const desc = decodeText(enc, body.subarray(1, z));
      const value = decodeText(enc, body.subarray(z + (wide ? 2 : 1)));
      put(t, desc, value);
    }
    if (len <= 0) break;
    p += 10 + len;
  }
  return t;
}

/** Vorbis-style "NAME=value" comments anywhere in `b` (flac, ogg vorbis and opus keep them in the first kilobytes). */
export function parseVorbisLike(b: Uint8Array): GainTags {
  const t: GainTags = {};
  const text = latin(b, 0, b.length);
  const re = /(REPLAYGAIN_(?:TRACK|ALBUM)_(?:GAIN|PEAK)|R128_(?:TRACK|ALBUM)_GAIN)=([^\u0000-\u001f]{1,32})/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) put(t, m[1], m[2]);
  return t;
}

/** iTunes freeform atoms (m4a): a name atom, then a data atom with the text. */
export function parseMp4(b: Uint8Array): GainTags {
  const t: GainTags = {};
  const text = latin(b, 0, b.length);
  const re = /(REPLAYGAIN_(?:TRACK|ALBUM)_(?:GAIN|PEAK))/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const at = text.indexOf("data", m.index + m[1].length);
    if (at < 0 || at - (m.index + m[1].length) > 64) continue;
    const val = text.slice(at + 4 + 8, at + 4 + 8 + 32).replace(/[^ -~].*$/s, "");
    put(t, m[1], val);
  }
  return t;
}

/** Reads the tags out of the first bytes of a file of this kind. */
export function parseGainTags(b: Uint8Array, ext: string): GainTags {
  const e = ext.toLowerCase();
  if (e === "mp3" || latin(b, 0, 3) === "ID3") {
    const t = parseId3(b);
    if (t.track !== undefined || t.album !== undefined) return t;
  }
  if (e === "flac" || e === "ogg" || e === "oga" || e === "opus") return parseVorbisLike(b);
  if (e === "m4a" || e === "mp4" || e === "aac") return parseMp4(b);
  return {};
}

/** The level for a mode: the album's in album mode when it has one, else the track's. Never a boost that clips (when the peak is known). */
export function gainFor(t: GainTags, mode: "off" | "track" | "album", preampDb = 0): number {
  if (mode === "off") return 0;
  const g = mode === "album" ? (t.album ?? t.track) : (t.track ?? t.album);
  if (g === undefined) return 0;
  const peak = mode === "album" ? (t.albumPeak ?? t.trackPeak) : (t.trackPeak ?? t.albumPeak);
  let db = g + preampDb;
  if (peak && peak > 0 && db > 0) db = Math.min(db, -20 * Math.log10(peak));
  return Math.max(-30, Math.min(15, db));
}

/** How many bytes of the file's start hold the tags. */
export const TAG_BYTES = 1024 * 1024;

/** The first bytes of the file, streamed and cut (never the whole file). */
export async function readHead(url: string, n = TAG_BYTES): Promise<Uint8Array> {
  // Only the start is asked for (a 4 GB file is never streamed just to read its tags).
  const r = await fetch(url, { headers: { Range: `bytes=0-${n - 1}` } });
  const rd = r.body?.getReader();
  if (!rd) return new Uint8Array(await r.arrayBuffer()).subarray(0, n);
  const out = new Uint8Array(n);
  let got = 0;
  while (got < n) {
    const { value, done } = await rd.read();
    if (done || !value) break;
    const take = Math.min(value.length, n - got);
    out.set(value.subarray(0, take), got);
    got += take;
  }
  void rd.cancel().catch(() => undefined);
  return out.subarray(0, got);
}
