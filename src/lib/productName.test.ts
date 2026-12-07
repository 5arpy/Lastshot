// T14: the name shown in the title bar, taskbar and Task Manager is "Lastshot" (never "Lastshot Instant Replay").
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("product name", () => {
  it("the page title and the window config say Lastshot", () => {
    expect(readFileSync("index.html", "utf8")).toMatch(/<title>Lastshot<\/title>/);
    const c = JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8"));
    expect(c.productName).toBe("Lastshot");
    for (const w of c.app.windows) expect(w.title).toBe("Lastshot");
  });
  it("the torn-out window title starts with Lastshot", () => {
    expect(readFileSync("src/App.tsx", "utf8")).toContain("`Lastshot – ${me.tabs");
  });
});
