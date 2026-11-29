import { describe, expect, it } from "vitest";
import { actTargets, arrowTarget, clickSelect } from "./binSelect";

const order = ["a", "b", "c", "d", "e"];
describe("media bin selection", () => {
  it("click selects one, ctrl toggles, shift takes the range", () => {
    let s = clickSelect(order, { sel: [], anchor: null }, "b", {});
    expect(s.sel).toEqual(["b"]);
    s = clickSelect(order, s, "d", { ctrl: true });
    expect(s.sel).toEqual(["b", "d"]);
    s = clickSelect(order, s, "b", { ctrl: true });
    expect(s.sel).toEqual(["d"]);
    s = clickSelect(order, { sel: ["b"], anchor: "b" }, "e", { shift: true });
    expect(s.sel).toEqual(["b", "c", "d", "e"]);
    expect(s.anchor).toBe("b");
    s = clickSelect(order, { sel: ["b"], anchor: "b" }, "a", { shift: true });
    expect(s.sel).toEqual(["a", "b"]);
  });
  it("acts on the selection when the card is in it, else on the card alone", () => {
    expect(actTargets(order, ["d", "b"], "d")).toEqual(["b", "d"]);
    expect(actTargets(order, ["d", "b"], "a")).toEqual(["a"]);
  });
  it("arrows move in the grid and stop at the edges", () => {
    expect(arrowTarget(5, 0, "ArrowLeft", 2)).toBe(0);
    expect(arrowTarget(5, 0, "ArrowDown", 2)).toBe(2);
    expect(arrowTarget(5, 4, "ArrowDown", 2)).toBe(4);
    expect(arrowTarget(5, -1, "ArrowRight", 2)).toBe(0);
    expect(arrowTarget(5, 2, "End", 2)).toBe(4);
  });
});
