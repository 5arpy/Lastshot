import { beforeEach, describe, expect, it } from "vitest";
import { _resetCovers, clearCover, coverOf, setCover, withCover } from "./covers";
import type { ClipMetadata } from "./types";

const clip = { path: "C:/Clips/a.mp4", thumbnail: "data:x" } as ClipMetadata;
const mem = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k), clear: () => mem.clear() };
beforeEach(() => {
  mem.clear();
  _resetCovers();
});

describe("covers", () => {
  it("a cover replaces the first-frame picture and survives a reload", () => {
    expect(withCover(clip)).toBe(clip);
    setCover("C:/Clips/A.mp4", 12.3456);
    expect(coverOf("c:/clips/a.mp4")).toBe(12.35);
    expect(withCover(clip).thumbnail).toBeNull();
    _resetCovers();
    expect(coverOf(clip.path)).toBe(12.35);
    clearCover(clip.path);
    expect(coverOf(clip.path)).toBeUndefined();
    expect(withCover(clip)).toBe(clip);
  });
});
