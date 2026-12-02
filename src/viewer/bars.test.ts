import { describe, expect, it } from "vitest";
import { DEFAULT_PREFS, readPrefs } from "./prefs";

const store = (o: unknown) => ({ getItem: () => JSON.stringify(o), setItem: () => undefined });

describe("the bar settings", () => {
  it("default to: hide after 2 s on rest, edge shows the bar, pointer hides, windows keep their docked bars", () => {
    expect(DEFAULT_PREFS).toMatchObject({ barsDelay: 2, barsEdge: true, barsEdgeOnly: false, barsKeepPaused: false, hideCursor: true, floatBars: false });
  });
  it("keep what the user set and repair what is not valid", () => {
    expect(readPrefs(store({ barsDelay: 0, barsEdgeOnly: true, floatBars: true, hideCursor: false })).barsDelay).toBe(0);
    expect(readPrefs(store({ barsDelay: -3 })).barsDelay).toBe(2);
    expect(readPrefs(store({ barsDelay: "x" })).barsDelay).toBe(2);
    const p = readPrefs(store({ barsEdgeOnly: true, floatBars: true, hideCursor: false, barsEdge: false }));
    expect(p).toMatchObject({ barsEdgeOnly: true, floatBars: true, hideCursor: false, barsEdge: false });
  });
});
