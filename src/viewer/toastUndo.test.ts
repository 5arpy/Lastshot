import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// Card playlist F104: a toast whose action undoes says Undo; one that redoes says Redo (never the other way round).
describe("toast action words in useQueue", () => {
  const src = readFileSync(resolve(__dirname, "useQueue.ts"), "utf8");
  it("every toast action that calls hist.undo is labelled Undo", () => {
    const acts = [...src.matchAll(/\{ label: "([^"]+)", run: \(\) => void hist\.(undo|redo)\(\) \}/g)];
    expect(acts.length).toBeGreaterThan(3);
    for (const [, label, fn] of acts) expect(label.toLowerCase()).toBe(fn);
  });
  it("Add and Back to the folder's order offer Undo", () => {
    expect(src).toMatch(/Added \$\{baseName\(added\[0\]\)\}[^\n]*label: "Undo"/);
    expect(src).toMatch(/shuffleOn \? "Shuffle is still on\." : undefined, \{ label: "Undo"/);
  });
});
