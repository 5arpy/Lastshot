import { afterEach, describe, expect, it, vi } from "vitest";
import { assetUrl } from "../lib/bridge";
import { withoutSourceTs } from "./io";
import { readResume, writeResume } from "./resume";

const mem = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
};

afterEach(() => vi.unstubAllGlobals());

describe("assetUrl", () => {
  it("escapes # % ? & and quotes in a path so the file name survives as one segment", () => {
    vi.stubGlobal("window", { __TAURI__: { core: {} } });
    const p = "C:\\Clips\\a #1 100% what? A&B 'x'.mp4";
    const u = assetUrl(p);
    expect(u.startsWith("http://asset.localhost/")).toBe(true);
    const tail = u.slice("http://asset.localhost/".length);
    expect(tail).not.toMatch(/[#?& ]/);
    expect(tail).not.toMatch(/%(?![0-9A-F]{2})/);
    expect(decodeURIComponent(tail)).toBe(p);
  });
});

describe("source .ts files", () => {
  const e = (name: string, size: number) => ({ name, path: `C:\\d\\${name}`, size });
  it("a small .ts is dropped at once and other files stay", async () => {
    vi.stubGlobal("window", {});
    const out = await withoutSourceTs([e("a.mp4", 10), e("app.ts", 4000), e("b.mp3", 5)]);
    expect(out.map((x) => x.name)).toEqual(["a.mp4", "b.mp3"]);
  });
  it("a big .ts is kept only when the engine says it is a transport stream", async () => {
    const invoke = vi.fn(async (_c: string, a: { paths: string[] }) => a.paths.map((p) => p.endsWith("cam.ts")));
    vi.stubGlobal("window", { __TAURI__: { core: { invoke } } });
    const out = await withoutSourceTs([e("cam.ts", 5e6), e("bundle.ts", 5e6), e("a.mp4", 10)]);
    expect(out.map((x) => x.name)).toEqual(["cam.ts", "a.mp4"]);
    expect(invoke).toHaveBeenCalledWith("viewer_real_ts", { paths: ["C:\\d\\cam.ts", "C:\\d\\bundle.ts"] });
  });
});

describe("resume map eviction", () => {
  it("drops the least recently played file, not the oldest first written", () => {
    const s = mem();
    writeResume("first.mp4", 30, 300, s, 1);
    for (let i = 0; i < 400; i++) writeResume(`f${i}.mp4`, 30, 300, s, 10 + i);
    writeResume("first.mp4", 60, 300, s, 5000); // played again just now
    writeResume("extra.mp4", 30, 300, s, 6000);
    const m = readResume(s);
    expect(Object.keys(m).length).toBe(400);
    expect(m["first.mp4"]).toBeDefined();
    expect(m["f0.mp4"]).toBeUndefined();
  });
});
