import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SETTINGS_CATEGORIES, settingsCategory } from "./settingsCategories";
import { pageTitle } from "./pages";

// Card T40 (F8): the tab title and the page Settings shows come from one rule. Every <Section> is on a page,
// and its id in an address names that page, so lastshot://settings/<section> titles the tab with the page it shows.
const dir = join(__dirname, "..", "components");
const sections = readdirSync(dir)
  .filter((f) => f.endsWith(".tsx"))
  .flatMap((f) =>
    [...readFileSync(join(dir, f), "utf8").matchAll(/<Section\s+([^>]*?)title=/gs)].map((m) => ({
      file: f,
      id: /\bid="([^"]+)"/.exec(m[1])?.[1],
      category: /\bcategory="([^"]+)"/.exec(m[1])?.[1],
    })),
  )
  .filter((s) => s.id);

describe("one Settings page rule (T40)", () => {
  it("finds the sections", () => expect(sections.length).toBeGreaterThan(20));
  it("every section is on a page, and its id in an address names that page", () => {
    const ids = SETTINGS_CATEGORIES.map((c) => c.id);
    const wrong = sections.filter((s) => !ids.includes(s.category ?? s.id!) || settingsCategory(s.id) !== (s.category ?? s.id));
    expect(wrong.map((s) => `${s.file} ${s.id} -> ${s.category ?? "(none)"}`)).toEqual([]);
  });
  it("the tab title is the page shown", () => {
    expect(pageTitle("lastshot://settings/undo")).toBe("Settings: Undo & history");
    expect(pageTitle("lastshot://settings/app-startup")).toBe("Settings: App");
    expect(pageTitle("lastshot://settings/notes")).toBe("Settings: Clips & storage");
    expect(pageTitle("lastshot://settings/audio#sounds")).toBe("Settings: Audio");
    expect(pageTitle("lastshot://settings/nothing-like-it")).toBe("Settings: Instant replay");
  });
});
