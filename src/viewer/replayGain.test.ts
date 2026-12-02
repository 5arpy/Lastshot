import { describe, expect, it } from "vitest";
import { gainFor, parseGainTags, parseId3, parseMp4, parseVorbisLike } from "./replayGain";
import { barLevels, nextViz, smooth } from "./vizMath";

const ascii = (s: string) => Uint8Array.from(Array.from(s, (c) => c.charCodeAt(0) & 255));
const cat = (...p: Uint8Array[]) => {
  const out = new Uint8Array(p.reduce((n, x) => n + x.length, 0));
  let at = 0;
  for (const x of p) (out.set(x, at), (at += x.length));
  return out;
};
const synch = (n: number) => Uint8Array.from([(n >> 21) & 127, (n >> 14) & 127, (n >> 7) & 127, n & 127]);
const be32 = (n: number) => Uint8Array.from([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
const txxx = (ver: 3 | 4, desc: string, value: string) => {
  const body = cat(Uint8Array.from([0]), ascii(desc), Uint8Array.from([0]), ascii(value));
  return cat(ascii("TXXX"), ver === 4 ? synch(body.length) : be32(body.length), Uint8Array.from([0, 0]), body);
};
const id3 = (ver: 3 | 4, ...frames: Uint8Array[]) => {
  const body = cat(...frames);
  return cat(ascii("ID3"), Uint8Array.from([ver, 0, 0]), synch(body.length), body);
};

describe("ReplayGain tags", () => {
  it("reads an ID3v2.3 and v2.4 tag", () => {
    for (const v of [3, 4] as const) {
      const t = parseId3(id3(v, txxx(v, "REPLAYGAIN_TRACK_GAIN", "-6.50 dB"), txxx(v, "replaygain_album_gain", "-4.2 dB"), txxx(v, "REPLAYGAIN_TRACK_PEAK", "0.977")));
      expect(t.track).toBe(-6.5);
      expect(t.album).toBe(-4.2);
      expect(t.trackPeak).toBeCloseTo(0.977);
    }
  });
  it("skips other frames and a tag with nothing", () => {
    expect(parseId3(id3(4, txxx(4, "SOMETHING", "1")))).toEqual({});
    expect(parseId3(ascii("not a tag at all"))).toEqual({});
  });
  it("reads Vorbis comments and the Opus R128 tag", () => {
    const flac = cat(ascii("fLaC"), new Uint8Array(40), ascii("REPLAYGAIN_TRACK_GAIN=-7.25 dB"), Uint8Array.from([0, 0]), ascii("REPLAYGAIN_ALBUM_GAIN=-3.00 dB"));
    const t = parseVorbisLike(flac);
    expect(t.track).toBe(-7.25);
    expect(t.album).toBe(-3);
    const opus = parseVorbisLike(cat(ascii("OpusTags"), ascii("R128_TRACK_GAIN=-512")));
    expect(opus.track).toBeCloseTo(3);
  });
  it("reads an iTunes freeform atom", () => {
    const atom = cat(ascii("----"), ascii("REPLAYGAIN_TRACK_GAIN"), Uint8Array.from([0, 0, 0, 24]), ascii("data"), new Uint8Array(8), ascii("-5.10 dB"));
    expect(parseMp4(atom).track).toBe(-5.1);
  });
  it("picks by file kind", () => {
    expect(parseGainTags(id3(3, txxx(3, "REPLAYGAIN_TRACK_GAIN", "-1 dB")), "mp3").track).toBe(-1);
    expect(parseGainTags(ascii("junk"), "wav")).toEqual({});
  });
  it("turns tags into a level for the mode", () => {
    const t = { track: -6, album: -4, trackPeak: 0.9 };
    expect(gainFor(t, "off")).toBe(0);
    expect(gainFor(t, "track")).toBe(-6);
    expect(gainFor(t, "album")).toBe(-4);
    expect(gainFor({ track: -6 }, "album")).toBe(-6);
    expect(gainFor({}, "track")).toBe(0);
    expect(gainFor(t, "track", 3)).toBe(-3);
    // A boost never pushes a known peak past full scale.
    expect(gainFor({ track: 8, trackPeak: 0.8 }, "track")).toBeCloseTo(-20 * Math.log10(0.8));
    expect(gainFor({ track: -60 }, "track")).toBe(-30);
  });
});

describe("visualizer numbers", () => {
  it("spaces bars like hearing and finds a tone's bar", () => {
    const fft = 2048;
    const sr = 48000;
    const freq = new Uint8Array(fft / 2);
    freq[Math.round(1000 / (sr / fft))] = 255; // a 1 kHz tone
    const lv = barLevels(freq, 32, sr, fft);
    const top = lv.indexOf(Math.max(...lv));
    // 40 Hz to 16 kHz over 32 bars: 1 kHz sits about 60 % of the way up.
    expect(top).toBeGreaterThan(15);
    expect(top).toBeLessThan(23);
    expect(lv.filter((v) => v > 0).length).toBeLessThanOrEqual(2);
    expect(barLevels(new Uint8Array(1024), 16, sr, fft).every((v) => v === 0)).toBe(true);
  });
  it("lets a peak fall slowly and cycles the styles", () => {
    expect(smooth([1, 0], [0, 0.5])).toEqual([0.86, 0.5]);
    expect(nextViz("off")).toBe("bars");
    expect(nextViz("circle")).toBe("off");
  });
});
