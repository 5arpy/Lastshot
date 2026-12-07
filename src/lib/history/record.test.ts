// One history per tab (card app-keys-after-click T5, T13): recordChange is the one way a value change
// becomes a step; Ctrl+Z steps the scope of the place that shows. (Moved here from secondCheck.test.ts finding 2.)
import { beforeEach, describe, expect, it } from "vitest";
import { GONE, bindValue, notePress, pressKind, recordChange } from "./record";
import { _resetHistoryForTests, getScope, lastChangeElsewhere, scopeHere, setFocusScope } from "./scope";

const cell = (v: number) => ({ v, apply(x: number) {
  this.v = x;
} });

describe("one value history per tab", () => {
  beforeEach(_resetHistoryForTests);

  it("N changes, N Ctrl+Z = the start, Ctrl+Y forward again, stops at both ends", async () => {
    const a = cell(100);
    for (const [b, x] of [[100, 105], [105, 110], [110, 115]]) {
      a.v = x;
      recordChange({ label: "Volume", from: b, to: x, apply: (v) => a.apply(v) });
    }
    const s = scopeHere();
    const seen: number[] = [];
    for (let i = 0; i < 4; i++) {
      await s.undo();
      seen.push(a.v);
    }
    expect(seen).toEqual([110, 105, 100, 100]);
    expect(s.canUndo).toBe(false);
    await s.redo();
    await s.redo();
    expect(a.v).toBe(110);
    await s.redo();
    expect(a.v).toBe(115);
  });

  it("a wheel burst (500 ticks, one control) is one step named from where it started (R5)", () => {
    const a = cell(0);
    for (let i = 0; i < 500; i++) recordChange({ label: "Volume", from: i, to: i + 1, apply: (v) => a.apply(v), mergeKey: "vol", show: (v) => `${v} %` });
    const s = scopeHere();
    expect(s.tree.count).toBe(1);
    expect(s.tree.cur.label).toBe("Volume 0 % -> 500 %");
  });

  it("a step whose control is gone is skipped and says so; a remounted control (same key) gets it back (R3)", async () => {
    let alive = true;
    const a = cell(5);
    recordChange({ label: "Gain", from: 1, to: 5, apply: (v) => a.apply(v), mergeKey: "gain", alive: () => alive });
    alive = false;
    const s = scopeHere();
    const r = await s.undo();
    expect(r.moved).toBe(0);
    expect(r.skipped).toEqual(["Gain"]);
    expect(r.reason).toBe(GONE);
    const b = cell(0);
    bindValue<number>("gain", (v) => b.apply(v));
    expect((await s.redo()).moved).toBe(1);
    expect(b.v).toBe(5);
    expect((await s.undo()).moved).toBe(1);
    expect(b.v).toBe(1);
  });

  it("a value step in a state scope (editor, snip, draw) is put back by its control, the document state is not re-applied (R1)", async () => {
    const s = getScope<{ n: number }>("editor:x", { title: "Editor", kind: "state", rootState: { n: 0 } });
    const applied: number[] = [];
    s.attach((st) => applied.push(st.n));
    s.record({ n: 0 }, { n: 1 }, "Split");
    setFocusScope("editor:x");
    const a = cell(3);
    recordChange({ label: "Track volume", from: 2, to: 3, apply: (v) => a.apply(v) });
    expect(scopeHere()).toBe(s);
    await s.undo();
    expect(a.v).toBe(2);
    expect(applied).toEqual([]);
    await s.undo();
    expect(applied).toEqual([0]);
    await s.redo();
    await s.redo();
    expect(a.v).toBe(3);
  });

  it("Undo change undoes that control's own last step, wherever it is (I2); the last change elsewhere is named (I1)", () => {
    const a = cell(9);
    const b = cell(4);
    recordChange({ label: "A", from: 1, to: 9, apply: (v) => a.apply(v), mergeKey: "a" });
    recordChange({ label: "B", from: 2, to: 4, apply: (v) => b.apply(v), mergeKey: "b" });
    const s = scopeHere();
    expect(s.lastStepOf("a")?.label).toBe("A");
    expect(s.undoStepOf("a").ok).toBe(true);
    expect(a.v).toBe(1);
    expect(b.v).toBe(4);
    const other = getScope("app", { title: "Settings", kind: "cmd" });
    expect(lastChangeElsewhere(other)?.scope).toBe(s);
  });
});

// Card T35 (F4): a step merges only same-kind presses on one control within the group window.
describe("the merge rule: same kind of press, one control", () => {
  beforeEach(_resetHistoryForTests);
  const kinds = ["Slider", "Knob", "NumberField", "switch", "pick"];
  for (const kind of kinds) {
    it(`${kind}: click then arrow = 2 steps; a wheel burst = 1; held arrows = 1; an empty change = none`, () => {
      const a = cell(0);
      const rec = (from: unknown, to: unknown) => recordChange({ label: kind, from, to, apply: (v) => a.apply(v as number), mergeKey: kind });
      const s = scopeHere();
      notePress(pressKind({ type: "pointerdown" }));
      rec(0, 50);
      notePress(pressKind({ type: "keydown", key: "ArrowRight" }));
      rec(50, 55);
      expect(s.tree.count).toBe(2);
      notePress(pressKind({ type: "keydown", key: "ArrowRight" }));
      rec(55, 60);
      expect(s.tree.count).toBe(2);
      for (let i = 0; i < 3; i++) {
        notePress(pressKind({ type: "wheel" }));
        rec(60 + i, 61 + i);
      }
      expect(s.tree.count).toBe(3);
      notePress(pressKind({ type: "pointerdown" }));
      expect(rec(63, 63)).toBeNull();
      expect(rec([1, 2], [1, 2])).toBeNull();
      expect(s.tree.count).toBe(3);
      notePress(pressKind({ type: "pointerdown" }));
      rec(63, 70);
      notePress(pressKind({ type: "pointerdown" }));
      rec(70, 80);
      expect(s.tree.count).toBe(5);
    });
  }
  it("a merged burst says how many presses it holds; one press says nothing (I13, card I2)", () => {
    const a = cell(0);
    const rec = (from: number, to: number) => recordChange({ label: "Volume", from, to, apply: (v) => a.apply(v), mergeKey: "vol", show: (v) => `${v} %` });
    const s = scopeHere();
    notePress(pressKind({ type: "pointerdown" }));
    rec(0, 50);
    expect(s.tree.cur.label).toBe("Volume 0 % -> 50 %");
    for (let i = 0; i < 3; i++) {
      notePress(pressKind({ type: "wheel" }));
      rec(50 + i, 51 + i);
    }
    expect(s.tree.cur.label).toBe("Volume 50 % -> 53 % (3 wheel steps)");
    for (let i = 0; i < 2; i++) {
      notePress(pressKind({ type: "keydown", key: "ArrowLeft" }));
      rec(53 - i, 52 - i);
    }
    expect(s.tree.cur.label).toBe("Volume 53 % -> 51 % (2 key presses)");
    expect(s.tree.count).toBe(3);
  });
  it("a typed value is a step of its own, even right after arrows", () => {
    const rec = (from: number, to: number) => recordChange({ label: "Volume", from, to, apply: () => {}, mergeKey: "v" });
    notePress(pressKind({ type: "keydown", key: "ArrowUp" }));
    rec(0, 5);
    notePress(pressKind({ type: "keydown", key: "Enter" }, true));
    rec(5, 40);
    expect(scopeHere().tree.count).toBe(2);
  });
});
