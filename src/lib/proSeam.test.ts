import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MODULES } from "./modules";
import { PAGES, pageOf } from "./pages";
import { SNIP_KEYS, HUB_KEYS } from "../editor/keyTables";

/** The free app's tree (frontend and Rust) must hold no Lastshot Plus / Pro code: those features live in the private overlay behind the `pro` seam (SPLIT.md, size overlay 2026-12-02). */
const ROOT = join(__dirname, "..", "..");

function walk(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|rs)$/.test(n) && !/\.test\.ts$/.test(n)) out.push(p);
  }
  return out;
}

const files = [...walk(join(ROOT, "src")), ...walk(join(ROOT, "src-tauri", "src"))];
const text = new Map(files.map((f) => [f, readFileSync(f, "utf8")]));

/** Plus / Pro command names and flags that must not appear in the public tree (the seam files are listed below). */
const PLUS = [
  "vm_status", "vm_levels", "vm_set", "vm_launch",
  "pc_search", "pc_index_status", "pc_index_configure", "pc_index_rebuild", "pc_index_drives",
  "guard_log", "guard_export_log", "guard_snapshot", "guard_snapshots",
  "screen_snapshot", "sync_layers", "set_studio_layers", "get_studio_layers", "list_cameras", "get_preview_frame",
  "plus-extras", "__PLUS_EXTRAS__", "VITE_PLUS_EXTRAS",
];

describe("the free tree holds no Plus / Pro code (A16, A17, A27)", () => {
  for (const name of PLUS) {
    it(`no source mentions ${name}`, () => {
      const hits = [...text].filter(([f, t]) => new RegExp(`\b${name}\b`).test(t) && !f.endsWith("proSeam.test.ts")).map(([f]) => f.replace(ROOT, ""));
      expect(hits).toEqual([]);
    });
  }

  it("the registered command table (lib.rs) names no Plus module", () => {
    const lib = text.get(join(ROOT, "src-tauri", "src", "lib.rs")) ?? "";
    for (const m of ["studio::", "pc_index::", "audio_routing::vm_", "audio_guard::guard_snapshot", "audio_guard::guard_log", "voicemeeter"]) expect(lib.includes(m), m).toBe(false);
  });
});

describe("what the free build lists", () => {
  // A Pro/Plus build (VITE_PRO=1) lists Studio; this is about the Free build.
  it.skipIf(__PRO__)("Studio is not a module or a page (J4, A21)", () => {
    expect(MODULES.some((m) => m.id === "studio")).toBe(false);
    expect(PAGES.some((p) => p.kind === "studio")).toBe(false);
    // An old address or saved tab opens the normal Home, never a blank page.
    expect(pageOf("lastshot://studio").kind).toBe("home");
  });

  it("the returned features have their keys in the snip and hub keymaps (J2, A10 to A13)", () => {
    const snip = SNIP_KEYS.map((s) => s.label.toLowerCase()).join("\n");
    const hub = HUB_KEYS.map((s) => s.label.toLowerCase()).join("\n");
    for (const w of ["scrolling screenshot", "pin live", "draw on the screen"]) expect(snip, w).toContain(w);
    expect(hub).toContain("draw");
    expect(hub).toContain("pin");
  });
});
