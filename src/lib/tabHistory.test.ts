import { describe, expect, it } from "vitest";
import { around, jump, step, visit } from "./tabHistory";

describe("tab history", () => {
  it("goes back and forward like a browser tab", () => {
    let h = visit(undefined, "a");
    h = visit(h, "b");
    h = visit(h, "c");
    expect(step(h, 1)).toBeNull();
    const b = step(h, -1)!;
    expect(b.loc).toBe("b");
    const a = step(b.h, -1)!;
    expect(a.loc).toBe("a");
    expect(step(a.h, -1)).toBeNull();
    expect(step(a.h, 1)!.loc).toBe("b");
  });
  it("a new place after going back drops the steps ahead", () => {
    let h = visit(visit(visit(undefined, "a"), "b"), "c");
    h = step(h, -1)!.h;
    h = visit(h, "d");
    expect(h.list).toEqual(["a", "b", "d"]);
    expect(step(h, 1)).toBeNull();
  });
  it("the same place twice is one step", () => {
    const h = visit(visit(undefined, "a"), "a");
    expect(h.list).toEqual(["a"]);
  });
  it("lists the steps around and jumps to one", () => {
    const h = visit(visit(visit(undefined, "a"), "b"), "c");
    expect(around(h, -1).map((s) => s.loc)).toEqual(["b", "a"]);
    expect(around(h, 1)).toEqual([]);
    expect(jump(h, 0)!.loc).toBe("a");
  });
});
