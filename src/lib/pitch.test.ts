import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { PITCH } from "./pitch";
import { NEWS, baseVersion, newsToShow } from "./whatsNew";
import { crashNotice, welcomePatch, WELCOME_DEFAULTS } from "./firstRun";
import { t, addLanguage, setLanguage } from "./i18n";

const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");

describe("one pitch", () => {
  it("is the same in the README, the installer config and both manifests", () => {
    expect(read("README.md")).toContain(PITCH);
    expect(JSON.parse(read("src-tauri/tauri.conf.json")).bundle.shortDescription).toBe(PITCH);
    expect(read("distribution/winget/5arpy.Lastshot.locale.en-US.yaml")).toContain(PITCH);
    expect(JSON.parse(read("distribution/scoop/lastshot.json")).description).toBe(PITCH);
  });
  it("ends the README line the way the pitch does", () => {
    expect(PITCH.endsWith(".")).toBe(true);
  });
});

describe("what's new", () => {
  it("says nothing on a fresh install or when already seen", () => {
    expect(newsToShow("2.0.0", null)).toBeNull();
    expect(newsToShow("2.0.0-beta.3", "2.0.0")).toBeNull();
  });
  it("says it once after an update to a version that has news", () => {
    expect(newsToShow("2.0.0", "1.9.2")?.version).toBe("2.0.0");
    expect(newsToShow("2.0.1", "2.0.0")).toBeNull();
  });
  it("keeps the newest entry first and versions plain", () => {
    expect(NEWS[0].version).toBe(baseVersion(NEWS[0].version));
  });
});

describe("first run", () => {
  it("asks for start with Windows and the update check, both on", () => {
    expect(welcomePatch(WELCOME_DEFAULTS)).toEqual({ launchAtStartup: true, checkUpdatesOnStartup: true });
    expect(welcomePatch({ startWithWindows: false, checkUpdates: true }).launchAtStartup).toBe(false);
  });
  it("tells about a crash or an unclean end once", () => {
    const s = (unix: number, kind: string, bad = false) => ({ unix, kind, previousEndedUnexpectedly: bad });
    expect(crashNotice([s(10, "opened by you")], 0)).toBeNull();
    expect(crashNotice([s(10, "after a crash")], 0)?.key).toBe("crash.restarted");
    expect(crashNotice([s(10, "at sign-in", true)], 0)?.key).toBe("crash.unclean");
    expect(crashNotice([s(10, "after a crash")], 10)).toBeNull();
    expect(crashNotice([], 0)).toBeNull();
  });
});

describe("string table", () => {
  it("fills values and falls back to English", () => {
    expect(t("news.title", { version: "2.0.0" })).toBe("Lastshot 2.0.0");
    addLanguage("xx", { "about.title": "Zz" });
    setLanguage("xx");
    expect(t("about.title")).toBe("Zz");
    expect(t("about.report")).toBe("Report a problem");
    setLanguage("en");
  });
});
