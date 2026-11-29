import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ACTIONS } from "./actions";

/** Every source file of the app (page and Rust), except the registry itself and tests. */
function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (/\.(tsx?|rs)$/.test(name) && !/\.test\.tsx?$/.test(name) && name !== "actions.ts" && name !== "actions.rs") out.push(p);
  }
  return out;
}
const root = join(__dirname, "..", "..");
const files = [...sources(join(root, "src")), ...sources(join(root, "src-tauri", "src"))].map((p) => ({ p, text: readFileSync(p, "utf8") }));

describe("action names come from one place", () => {
  it("no surface spells out the capture hub or Snip an area by hand", () => {
    for (const id of ["hub", "area"] as const) {
      for (const word of [ACTIONS[id].label, ACTIONS[id].about]) {
        // cli.rs: a const table needs a literal; its Rust test checks it matches.
        const hits = files.filter((f) => !f.p.endsWith("cli.rs")).filter((f) => f.text.includes(`"${word}"`) || f.text.includes(`'${word}'`) || f.text.includes(`>${word}<`)).map((f) => f.p);
        expect(hits, `"${word}" is hard-coded; use ACTIONS.${id}`).toEqual([]);
      }
    }
  });

  it("the old names for Alt+S are gone", () => {
    for (const stale of ["Open the hub", "Snip: screenshot", "the Screenshot key twice"]) {
      expect(files.filter((f) => f.text.includes(stale)).map((f) => f.p), stale).toEqual([]);
    }
  });
});
