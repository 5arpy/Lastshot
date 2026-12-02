import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The capture hub mounts app components (Settings, Quick settings, the clip list) in a place their
// usual host is not: a missing optional handler or a control that needs keys fails silently there.
// 2026-11-30: the Settings rail did nothing in the hub (no onPage passed; every click was onPage?.()).
const dir = new URL("./", import.meta.url);
const files = readdirSync(dir).filter((f) => f.endsWith(".tsx"));
const src = (f: string) => readFileSync(new URL(f, dir), "utf8");

describe("components work in every host (the hub too)", () => {
  it("no visible control calls only an optional handler (it would be a silent no-op where the host omits it)", () => {
    const hits: string[] = [];
    for (const f of files) {
      src(f)
        .split("\n")
        .forEach((l, i) => {
          if (/onClick=\{\(\) => (void )?on[A-Z]\w*\?\.\(|onClick=\{on[A-Z]\w*\?\.\}/.test(l)) hits.push(`${f}:${i + 1}`);
        });
    }
    expect(hits).toEqual([]);
  });

  it("Settings keeps its own page when its host does not drive it", () => {
    const s = src("SettingsPanel.tsx");
    expect(s).toMatch(/const onPage = onPageProp \?\? setOwnPage/);
    // The hub hands its jump-to-section as the page, so a section in another category shows.
    expect(src("SnipHub.tsx")).toMatch(/<SettingsPanel[\s\S]*?page=\{focus \?\? null\}/);
  });

  it("every shortcut recorder is marked as needing keys (the hub over a game has none)", () => {
    const missing: string[] = [];
    for (const f of files) {
      const lines = src(f).split("\n");
      lines.forEach((l, i) => {
        if (!/title=\{?[^}]*"Click, then press the new/.test(l)) return;
        const near = lines.slice(Math.max(0, i - 3), i + 1).join("\n");
        if (!near.includes("data-needs-keys")) missing.push(`${f}:${i + 1}`);
      });
    }
    expect(missing).toEqual([]);
  });

  it("the hub's mouse opens the page's own list for a dropdown in both hosts", () => {
    expect(src("LiveHub.tsx")).toMatch(/onSelect: \(el\) =>/);
    expect(src("SnipOverlay.tsx")).toMatch(/onSelect: \(el\) =>/);
  });
});
