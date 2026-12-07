import { beforeEach, describe, expect, it, vi } from "vitest";

// Card app-keys-after-click T18, R20: the Settings history kept after a restart brings value steps back
// (a store row, a control's own step adopted by its store, a slider paired with its save), and a profile
// kept before this pass (steps without `store`, a bare settings save) still replays.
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

const writePrefs = vi.fn();
vi.mock("../../viewer/prefs", () => ({ readPrefs: vi.fn(() => ({})), writePrefs: (p: unknown) => writePrefs(p) }));

const TREE = "lastshot.history.tree.v1.app";
const tick = () => new Promise((r) => setTimeout(r, 0));
/** A fresh start of the app on the same profile (the same localStorage). */
async function start() {
  vi.resetModules();
  const ops = await import("./ops");
  const record = await import("./record");
  const scope = await import("./scope");
  const settings: Record<string, unknown> = { bufferSeconds: 30, theme: "dark" };
  const patch = vi.fn((p: Record<string, unknown>) => Object.assign(settings, p));
  ops.settingsApply.patch = patch;
  ops.settingsApply.get = () => settings;
  return { ops, record, scope, patch, settings };
}

beforeEach(() => {
  (globalThis as unknown as { localStorage: Mem }).localStorage = new Mem();
  writePrefs.mockClear();
});

describe("kept Settings history (T18)", () => {
  it("replays every kind of value step after a restart", async () => {
    let s = await start();
    const app = s.ops.appScope();
    // (a) a row kept in its store
    s.ops.recordStore("viewer", "Viewer: play when a file opens", { autoplay: true }, { autoplay: false }, () => {});
    // (b) a control's own step (a Slider) adopted by its store
    s.record.recordChange({ label: "Volume look", from: 1, to: 2, apply: () => {}, mergeKey: "slider:look", scope: app });
    s.ops.recordStore("viewer", "Volume look", { look: 1 }, { look: 2 }, () => {});
    // (c) a Settings slider paired with its save
    s.record.recordChange({ label: "Replay length", from: 30, to: 60, apply: () => {}, mergeKey: "slider:bufferSeconds", scope: app });
    s.ops.recordSettings({ bufferSeconds: 30 }, { bufferSeconds: 60 }, ["bufferSeconds"]);
    expect(app.tree.count).toBe(3);
    app.flush();
    expect(localStorage.getItem(TREE)).toBeTruthy();

    s = await start();
    const back = s.ops.appScope();
    expect(back.tree.count).toBe(3);
    expect((await back.undo()).ok).toBe(true);
    expect(s.patch).toHaveBeenCalledWith({ bufferSeconds: 30 });
    expect((await back.undo()).ok).toBe(true);
    await tick();
    expect(writePrefs).toHaveBeenLastCalledWith({ look: 1 });
    expect((await back.undo()).ok).toBe(true);
    await tick();
    expect(writePrefs).toHaveBeenLastCalledWith({ autoplay: true });
    // and redo goes the same way back
    expect((await back.redo()).ok).toBe(true);
    await tick();
    expect(writePrefs).toHaveBeenLastCalledWith({ autoplay: false });
  });

  it("an old profile's steps still replay (kept before this pass: no store field, a bare save)", async () => {
    const now = Date.now() - 60_000;
    const node = (id: number, parent: number | null, label: string, cmd?: unknown) => ({ id, parent, children: [] as number[], follow: null, label, time: now + id, kind: "edit", cmd, size: 64 });
    const root = node(0, null, "Start");
    const a = node(1, 0, "Change replay length", { kind: "settings.patch", data: { before: { bufferSeconds: 30 }, after: { bufferSeconds: 90 } } });
    const b = node(2, 1, "Viewer: play when a file opens", { kind: "value", data: { key: "pref:viewer.autoplay", from: true, to: false, name: "Viewer: play when a file opens", label: "Viewer: play when a file opens" } });
    const c = node(3, 2, "Volume 70 % -> 50 %", { kind: "value", data: { key: "slider:gone", from: 70, to: 50, name: "Volume", label: "Volume 70 % -> 50 %" } });
    root.children = [1];
    a.children = [2];
    b.children = [3];
    for (const n of [root, a, b, c]) (n as { follow: number | null }).follow = n.children[0] ?? null;
    localStorage.setItem(TREE, JSON.stringify({ v: 1, nodes: [root, a, b, c], current: 3, nextId: 4 }));

    const s = await start();
    s.settings.bufferSeconds = 90;
    const app = s.ops.appScope();
    expect(app.tree.count).toBe(3);
    // A step whose control is gone is skipped and said (the default: skip it and say why); the store row behind it replays.
    const first = await app.undo();
    expect(first.ok).toBe(true);
    expect(first.skipped ?? []).toEqual(["Volume 70 % -> 50 %"]);
    expect(first.label).toBe("Viewer: play when a file opens");
    await tick();
    expect(writePrefs).toHaveBeenLastCalledWith({ autoplay: true });
    expect((await app.undo()).ok).toBe(true);
    expect(s.patch).toHaveBeenCalledWith({ bufferSeconds: 30 });
  });
});

// C1: Ctrl+Z anywhere (record.ts stepHere) and a toolbar or panel Undo (panel.ts stepScope) say the same note with the same button.
describe("one undo note (C1)", () => {
  it("stepHere and stepScope give the same title, body and button", async () => {
    const notes: { title: string; body?: string; tone: string; action?: { label: string } }[] = [];
    const w = new EventTarget();
    w.addEventListener("lastshot:toast", (e) => notes.push((e as CustomEvent).detail));
    (globalThis as unknown as { window: EventTarget }).window = w;
    (globalThis as unknown as { document: unknown }).document = { addEventListener: () => {}, visibilityState: "visible", querySelector: () => null };
    try {
      const { record, scope } = await start();
      const panel = await import("./panel");
      const s = scope.getScope<unknown>("c1", { title: "Test", kind: "cmd" });
      scope.setFocusScope("c1");
      let v = 70;
      const put = (x: number) => void (v = x);
      const show = (x: unknown) => `${x} %`;
      record.recordChange({ label: "Volume", from: 70, to: 50, apply: put, show, mergeKey: "slider:c1", scope: s });
      v = 50;
      await record.stepHere("undo");
      expect(v).toBe(70);
      await record.stepHere("redo");
      await panel.stepScope(s, "undo");
      await panel.stepScope(s, "redo");
      const [a, b, c, d] = notes.map((n) => ({ title: n.title, body: n.body, tone: n.tone, button: n.action?.label }));
      expect(a).toEqual({ title: "Undone: Volume 70 % -> 50 %", body: undefined, tone: "info", button: "Redo" });
      expect(c).toEqual(a);
      expect(b).toEqual({ title: "Redone: Volume 70 % -> 50 %", body: undefined, tone: "info", button: "Undo" });
      expect(d).toEqual(b);
    } finally {
      delete (globalThis as unknown as { window?: unknown }).window;
      delete (globalThis as unknown as { document?: unknown }).document;
    }
  });
});

// C5: the added folders are a Files step when Clips links them, one named Settings step when Settings adds or removes one.
describe("added folders in the Settings history (C5)", () => {
  it("records a named save of the folders, never an unnamed one", async () => {
    const s = await start();
    const app = s.ops.appScope();
    s.ops.recordSettings({ libraryFolders: ["E:/a"] }, { libraryFolders: ["E:/a", "E:/b"] }, ["libraryFolders"]);
    expect(app.tree.count).toBe(0);
    s.ops.nameNextSettings("Stop showing E:/a", ["libraryFolders"]);
    s.settings.libraryFolders = ["E:/b"];
    s.ops.recordSettings({ libraryFolders: ["E:/a", "E:/b"] }, { libraryFolders: ["E:/b"] }, ["libraryFolders"]);
    expect(app.tree.count).toBe(1);
    expect((await app.undo()).ok).toBe(true);
    expect(s.patch).toHaveBeenCalledWith({ libraryFolders: ["E:/a", "E:/b"] });
  });
});

// Card app-keys-after-click C22: a burst of value ticks (held arrows on a NumberField), each followed by its save, is ONE step
// whether or not the first tick's save was already paired.
describe("a burst of paired value steps is one step (C22)", () => {
  it("3 ticks, each with its save, are one step that undoes to the first value", async () => {
    const s = await start();
    const app = s.ops.appScope();
    let v = 30;
    for (const to of [31, 32, 33]) {
      s.record.recordChange({ label: "Replay length", from: v, to, apply: () => {}, mergeKey: "number:bufferSeconds", scope: app });
      s.ops.recordSettings({ bufferSeconds: v }, { bufferSeconds: to }, ["bufferSeconds"]);
      v = to;
    }
    expect(app.tree.count).toBe(1);
    expect((await app.undo()).ok).toBe(true);
    expect(s.patch).toHaveBeenLastCalledWith({ bufferSeconds: 30 });
  });

  it("the same with the save landing after a moment (a later tick of the burst)", async () => {
    const s = await start();
    const app = s.ops.appScope();
    s.record.recordChange({ label: "Replay length", from: 30, to: 31, apply: () => {}, mergeKey: "number:bufferSeconds", scope: app });
    s.record.recordChange({ label: "Replay length", from: 31, to: 32, apply: () => {}, mergeKey: "number:bufferSeconds", scope: app });
    s.ops.recordSettings({ bufferSeconds: 30 }, { bufferSeconds: 31 }, ["bufferSeconds"]);
    s.ops.recordSettings({ bufferSeconds: 31 }, { bufferSeconds: 32 }, ["bufferSeconds"]);
    s.record.recordChange({ label: "Replay length", from: 32, to: 33, apply: () => {}, mergeKey: "number:bufferSeconds", scope: app });
    s.ops.recordSettings({ bufferSeconds: 32 }, { bufferSeconds: 33 }, ["bufferSeconds"]);
    expect(app.tree.count).toBe(1);
    expect((await app.undo()).ok).toBe(true);
    expect(s.patch).toHaveBeenLastCalledWith({ bufferSeconds: 30 });
  });
});
