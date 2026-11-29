import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// A row that shows a "changed" dot (`{...d("key")}`) must be counted and reset
// by "Reset this section" and the Changed chip: the key is in RESET_KEYS.
describe("changed dots and reset keys agree", () => {
  const src = readFileSync(new URL("./SettingsPanel.tsx", import.meta.url), "utf8");
  const block = /const RESET_KEYS = \{([\s\S]*?)\n\};/.exec(src)![1];
  const reset = new Set([...block.matchAll(/"(\w+)"/g)].map((m) => m[1]));
  const dots = [...src.matchAll(/\{\.\.\.d\("(\w+)"\)\}/g)].map((m) => m[1]);

  it("finds the dot rows", () => expect(dots.length).toBeGreaterThan(15));
  it("every dot key is reset with its section", () => {
    expect(dots.filter((k) => !reset.has(k))).toEqual([]);
  });
});
