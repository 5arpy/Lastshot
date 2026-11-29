import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { HUB_KEYS, SNIP_KEYS } from "../editor/keyTables";
import { HUB_LABEL } from "../editor/keys";

const overlay = readFileSync(new URL("./SnipOverlay.tsx", import.meta.url), "utf8");
const hub = readFileSync(new URL("./SnipHub.tsx", import.meta.url), "utf8");
const labels = new Set(SNIP_KEYS.map((s) => s.label));

/** Every label the overlay looks a key up by must exist in the snip registry (a renamed action must not silently lose its key). */
describe("capture finish: names come from the registry", () => {
  it("every keyText / tipOf label exists in the snip keymap", () => {
    const used = new Set<string>();
    for (const m of overlay.matchAll(/keyText\("([^"]+)"\)/g)) used.add(m[1]);
    for (const m of overlay.matchAll(/tipOf\("([^"]+)"(?:, "([^"]+)")?\)/g)) used.add(m[2] ?? m[1]);
    expect(used.size).toBeGreaterThan(10);
    const missing = [...used].filter((l) => !labels.has(l));
    expect(missing).toEqual([]);
  });

  it("the hub looks keys up by HUB_LABEL, never a spelled-out name", () => {
    expect(hub).not.toMatch(/hk\("/);
    const names = new Set(HUB_KEYS.map((s) => s.label));
    for (const v of Object.values(HUB_LABEL).flat()) expect(names.has(v as string)).toBe(true);
  });

  it("the actions with no built-in key are exactly the known ones (a new keyless action is a decision)", () => {
    const keyless = [...SNIP_KEYS, ...HUB_KEYS].filter((s) => !s.mouse && !s.keys).map((s) => s.label).sort();
    expect(keyless).toEqual(
      [
        "Crosshair lines on / off",
        "Screenshot in 3 seconds",
        "Screenshot in 5 seconds",
        "Screenshot in 10 seconds",
        "Copy the text as a table",
        "Hide e-mails, phone and card numbers",
        "Scrolling screenshot: I scroll it myself",
        "Open Home",
        "Open Clips",
        "Open the Editor",
        "Reset the hub layout",
      ].sort(),
    );
  });

  it("the sheet lists the snip's mouse gestures", () => {
    expect(SNIP_KEYS.filter((s) => s.mouse).length).toBeGreaterThan(8);
  });
});
