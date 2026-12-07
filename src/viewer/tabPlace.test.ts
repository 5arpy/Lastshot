import { beforeEach, describe, expect, it } from "vitest";
import { readTabPlace, writeTabPlace } from "./tabPlace";

describe("tab place (a restored tab comes back at its spot)", () => {
  beforeEach(() => {
    const m = new Map<string, string>();
    (globalThis as { localStorage?: unknown }).localStorage = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, String(v)), clear: () => m.clear() };
  });
  it("keeps each tab's spot for the file it showed", () => {
    writeTabPlace("t1", "C:\\a.mp4", 45.25);
    writeTabPlace("t2", "C:\\b.mp4", 3);
    expect(readTabPlace("t1", "C:\\a.mp4")).toBe(45.25);
    expect(readTabPlace("t2", "C:\\b.mp4")).toBe(3);
  });
  it("forgets the spot when the tab now shows another file", () => {
    writeTabPlace("t1", "C:\\a.mp4", 45);
    expect(readTabPlace("t1", "C:\\other.mp4")).toBeNull();
    expect(readTabPlace("nope", "C:\\a.mp4")).toBeNull();
  });
  it("keeps only the newest 64 tabs and ignores bad times", () => {
    for (let i = 0; i < 70; i++) writeTabPlace(`t${i}`, "f", i);
    expect(readTabPlace("t0", "f")).toBeNull();
    expect(readTabPlace("t69", "f")).toBe(69);
    writeTabPlace("t69", "f", Number.NaN);
    expect(readTabPlace("t69", "f")).toBe(69);
  });
  it("survives a broken store", () => {
    localStorage.setItem("lastshot.viewer.tabPlace", "{not json");
    expect(readTabPlace("t1", "f")).toBeNull();
    writeTabPlace("t1", "f", 2);
    expect(readTabPlace("t1", "f")).toBe(2);
  });
});
