import { describe, expect, it } from "vitest";
import { shedOrder } from "./barFit";

describe("bottom bar shedding order", () => {
  it("hides low priorities first, the rightmost first among equals", () => {
    expect(shedOrder([6, 2, 2, 9, 3])).toEqual([2, 1, 4, 0, 3]);
  });
});

// F168 round trip with boxes made by hand: a control's decoration outside its button never counts as overflow, and
// a narrow bar sheds then regrows every control when it is wide again (the count badge used to keep it small).
import { fitRow, overflows } from "./barFit";
function fakeRow(width: number, items: { prio: number; w: number }[]) {
  const attrs = items.map(() => new Set<string>());
  const els: any[] = items.map((it, i) => ({
    dataset: { prio: String(it.prio) },
    hasAttribute: (n: string) => attrs[i].has(n),
    setAttribute: (n: string) => void attrs[i].add(n),
    removeAttribute: (n: string) => void attrs[i].delete(n),
    getClientRects: () => (attrs[i].has("data-shed") ? [] : [1]),
    getBoundingClientRect: (): { left: number; right: number } => {
      const left: number = els.slice(0, i).reduce((a: number, e: unknown) => a + (attrs[els.indexOf(e)].has("data-shed") ? 0 : items[els.indexOf(e)].w), 0);
      return { left, right: left + it.w };
    },
  }));
  const row = {
    children: els,
    querySelectorAll: () => els,
    getBoundingClientRect: () => ({ left: 0, right: width }),
    scrollWidth: width + 2, // a badge drawn outside its button: must not count
    clientWidth: width,
  };
  return { row: row as unknown as HTMLElement, attrs };
}
describe("bar fit round trip", () => {
  it("ignores decoration outside a button and regrows every control", () => {
    const items = [{ prio: 1, w: 40 }, { prio: 5, w: 40 }, { prio: 10, w: 40 }, { prio: 99, w: 40 }];
    const a = fakeRow(200, items);
    expect(overflows(a.row)).toBe(false);
    expect(fitRow(a.row)).toBe(0);
    const narrow = fakeRow(100, items);
    expect(fitRow(narrow.row)).toBeGreaterThan(0);
    expect(narrow.attrs.some((s) => s.has("data-shed"))).toBe(true);
    // wide again: the same elements, a wider row
    (narrow.row as unknown as { getBoundingClientRect: () => { left: number; right: number } }).getBoundingClientRect = () => ({ left: 0, right: 200 });
    expect(fitRow(narrow.row)).toBe(0);
    expect(narrow.attrs.every((s) => !s.has("data-shed"))).toBe(true);
  });
});
