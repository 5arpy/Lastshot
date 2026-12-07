import { describe, expect, it } from "vitest";
import { duplicatesOf, filterRows, rangeBetween, totalLength } from "./playlistFind";

const A = "C:\\m\\a.mp3";
const B = "C:\\m\\b.wav";
const X = "C:\\m\\x.mp3.bak";
const V = "C:\\v\\clip one.mp4";
const L = [A, B, X, V];
describe("playlist find", () => {
  it("filters on the shared grammar", () => {
    expect(filterRows(L, "")).toEqual(L);
    expect(filterRows(L, ".mp3")).toEqual([A]);
    expect(filterRows(L, ".mp3 OR .wav")).toEqual([A, B]);
    expect(filterRows(L, "-mp3")).toEqual([B, V]);
    expect(filterRows(L, "zzz")).toEqual([]);
  });
  it("ranges either way", () => {
    expect(rangeBetween(L, 2, 0)).toEqual(L.slice(0, 3));
  });
  it("finds duplicates and spares the one on show", () => {
    const d = [A, "c:/m/A.mp3", "C:\\o\\a.mp3"];
    expect(duplicatesOf(d, "", () => ({}))).toEqual([1]);
    expect(duplicatesOf(d, "C:\\o\\a.mp3", () => ({ size: 5 }))).toEqual([0, 1]);
  });
  it("totals the known lengths", () => {
    expect(totalLength(L, (p) => (p.endsWith("mp3") ? 60 : undefined), () => false)).toEqual({ seconds: 60, unknown: 3 });
  });
  it("keeps rows by length terms", () => {
    const facts = (p: string) => ({ length: p.endsWith("a.mp4") ? 3 : p.endsWith("b.mp4") ? 90 : undefined });
    const items = ["C:\\x\\a.mp4", "C:\\x\\b.mp4", "C:\\x\\c.png"];
    expect(filterRows(items, "length:>1m", facts)).toEqual(["C:\\x\\b.mp4"]);
    expect(filterRows(items, "length:<10s", facts)).toEqual(["C:\\x\\a.mp4"]);
  });
});
