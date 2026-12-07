import { beforeEach, describe, expect, it, vi } from "vitest";

// Card app-keys-after-click C20: a step of a row kept in a store is not put over a change made elsewhere since.
class Mem {
  m = new Map<string, string>();
  getItem(k: string) {
    return this.m.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.m.set(k, v);
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
  get length() {
    return this.m.size;
  }
  key(i: number) {
    return [...this.m.keys()][i] ?? null;
  }
}

const store: Record<string, unknown> = {};
const writePrefs = vi.fn((p: Record<string, unknown>) => Object.assign(store, p));
vi.mock("../../viewer/prefs", () => ({ readPrefs: () => store, writePrefs: (p: Record<string, unknown>) => writePrefs(p) }));

const tick = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  (globalThis as unknown as { localStorage: Mem }).localStorage = new Mem();
  for (const k of Object.keys(store)) delete store[k];
  writePrefs.mockClear();
});

describe("a store step and a change made elsewhere (C20)", () => {
  it("undo says so and leaves the newer value", async () => {
    vi.resetModules();
    const ops = await import("./ops");
    const app = ops.appScope();
    store.autoplay = true;
    ops.recordStore("viewer", "Viewer: play when a file opens", { autoplay: true }, { autoplay: false }, (p) => writePrefs(p));
    await tick();
    expect(store.autoplay).toBe(false);
    // the viewer's own panel changes the same value: no step
    store.autoplay = "other";
    const r = await app.undo();
    expect(r.ok).toBe(false);
    expect(r.skipped?.length ?? 0).toBe(1);
    expect(r.reason).toMatch(/changed again since/);
    expect(store.autoplay).toBe("other");
  });

  it("undo runs while the store still holds what the step left", async () => {
    vi.resetModules();
    const ops = await import("./ops");
    const app = ops.appScope();
    store.autoplay = true;
    ops.recordStore("viewer", "Viewer: play when a file opens", { autoplay: true }, { autoplay: false }, (p) => writePrefs(p));
    await tick();
    writePrefs.mockClear();
    expect((await app.undo()).ok).toBe(true);
    await tick();
    expect(writePrefs).toHaveBeenLastCalledWith({ autoplay: true });
  });
});
