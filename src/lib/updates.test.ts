import { describe, expect, it } from "vitest";
import { assetFor, cleanVersion, followsBetas, parseNotes, parseReleases, rangeFor, relationLine, versionLabel, whatToTell, type Release } from "./updates";
import { noticeVisible, type UpdateState } from "./updateStore";

const H = "a".repeat(64);
const rel = (tag: string, pre: boolean, body = "", extra: Record<string, unknown> = {}) => ({
  tag_name: tag,
  prerelease: pre,
  draft: false,
  published_at: "2026-12-01T10:00:00Z",
  html_url: `https://github.com/5arpy/Lastshot/releases/tag/${tag}`,
  body,
  assets: [
    { name: "lastshot_windows_x64.exe", browser_download_url: `https://github.com/5arpy/Lastshot/releases/download/${tag}/lastshot_windows_x64.exe`, size: 9_800_000, digest: `sha256:${H}` },
    { name: `Lastshot_${tag.slice(1)}_x64-setup.exe`, browser_download_url: `https://github.com/5arpy/Lastshot/releases/download/${tag}/Lastshot_${tag.slice(1)}_x64-setup.exe`, size: 3_600_000, digest: `sha256:${H}` },
  ],
  ...extra,
});

const BETA2 = `# Lastshot 2.0.0-beta.2 (pre-release)

A fix release for the 2.0 beta. **If you use beta.1, update.**

## Fixed
- **Settings opens again.** In beta.1 every open of Settings showed an error card ("Cannot access … before initialization").
- The toggle key starts instant replay again.

## New
- **Subtitles inside videos show at once,** like in VLC. The \`CC\` menu lists every track.

## Known limits in this beta
- The exe is unsigned.

## Download
- \`lastshot_windows_x64.exe\`: portable.
`;

const FEED = [
  rel("v2.1.0-beta.1", true, "## New\n- **Markers.** Mark moments."),
  rel("v2.0.0", false, "The 2.0 release.\n\n## Important fixes\n- **Replays could lose sound.** A replay saved right after start had no audio. (since 2.0.0-beta.2)\n## New\n- Everything from the betas."),
  rel("v2.0.0-beta.3", true, "## Fixed\n- Waveforms."),
  rel("v2.0.0-beta.2", true, BETA2),
  rel("v2.0.0-beta.1", true, "First beta."),
  { ...rel("v2.0.0-beta.9", true), draft: true },
  rel("nightly", true),
  rel("v1.9.1", false, "**Download:** run the installer.\n\nSee CHANGELOG.md for what changed."),
  rel("v1.9.0", false, ""),
];

describe("versions", () => {
  it("labels versions the way people say them", () => {
    expect(versionLabel("2.0.0-beta.3")).toBe("2.0 beta 3");
    expect(versionLabel("v2.0.0")).toBe("2.0");
    expect(versionLabel("1.9.1")).toBe("1.9.1");
    expect(versionLabel("2.0.0-rc.1")).toBe("2.0 RC 1");
    expect(cleanVersion("2.0.0-beta.3 · build abc123")).toBe("2.0.0-beta.3");
  });
  it("follows betas automatically while running one", () => {
    expect(followsBetas("auto", "2.0.0-beta.3")).toBe(true);
    expect(followsBetas("auto", "1.9.1")).toBe(false);
    expect(followsBetas("beta", "1.9.1")).toBe(true);
    expect(followsBetas("stable", "2.0.0-beta.3")).toBe(false);
  });
});

describe("release notes", () => {
  it("reads the fixed format: summary, groups in order, bold titles, no markdown left", () => {
    const n = parseNotes(BETA2);
    expect(n.structured).toBe(true);
    expect(n.summary).toBe("A fix release for the 2.0 beta. If you use beta.1, update.");
    expect(n.groups.map((g) => g.kind)).toEqual(["new", "fixed", "known"]);
    const fixed = n.groups.find((g) => g.kind === "fixed")!;
    expect(fixed.items[0].title).toBe("Settings opens again.");
    expect(fixed.items[1]).toEqual({ title: "", text: "The toggle key starts instant replay again.", since: undefined });
    expect(n.groups.find((g) => g.kind === "new")!.items[0].text).toContain("The CC menu");
    expect(JSON.stringify(n)).not.toMatch(/\*\*|`|lastshot_windows_x64/); // Download is left out
  });
  it("puts important fixes first and reads (since x)", () => {
    const n = parseNotes("## New\n- A\n## Important fixes\n- **Crash on save.** Fixed. (since 2.0.0-beta.2)\n## Fixed\n- **Important:** data loss on rename.");
    expect(n.groups[0].kind).toBe("important");
    expect(n.groups[0].items).toHaveLength(2);
    expect(n.groups[0].items[0]).toMatchObject({ title: "Crash on save.", since: "2.0.0-beta.2" });
    expect(n.groups[0].items[1].text).toBe("data loss on rename.");
  });
  it("shows a body that ignores the format as clean lines, without the download boilerplate", () => {
    const n = parseNotes("**Download:** `Lastshot_…_x64-setup.exe` below, run it, done.\n\nWindows may warn. Click **More info → Run anyway**.\n\nSee [CHANGELOG.md](https://x) for what changed.\n\nSaves are **twice** as fast.\n\n- Fixed the tray.");
    expect(n.structured).toBe(false);
    expect(n.summary).toBe("Saves are twice as fast.");
    expect(n.groups[0].items.map((i) => i.text)).toEqual(["Fixed the tray."]);
    expect(JSON.stringify(n)).not.toMatch(/Download|Run anyway|CHANGELOG/);
    expect(parseNotes("## Known limits\n- Windows SmartScreen may warn: Run anyway.").groups[0].items).toHaveLength(1); // kept inside a section
    expect(parseNotes("").groups).toEqual([]);
    expect(parseNotes(null).summary).toBe("");
  });
});

describe("releases", () => {
  const rs = parseReleases(FEED);
  it("drops drafts and words, sorts by version, reads tracks, assets and digests", () => {
    expect(rs.map((r) => r.version)).toEqual(["2.1.0-beta.1", "2.0.0", "2.0.0-beta.3", "2.0.0-beta.2", "2.0.0-beta.1", "1.9.1", "1.9.0"]);
    expect(rs[0].track).toBe("beta");
    expect(rs[1].track).toBe("stable");
    expect(rs[1].portable?.sha256).toBe(H);
    expect(rs[1].installer?.name).toBe("Lastshot_2.0.0_x64-setup.exe");
    expect(parseReleases({ message: "rate limited" })).toEqual([]);
  });
  it("needs a checkable file to update in place", () => {
    const noHash = parseReleases([{ ...rel("v3.0.0", false), assets: [{ name: "lastshot_windows_x64.exe", browser_download_url: "https://github.com/5arpy/Lastshot/releases/download/v3.0.0/lastshot_windows_x64.exe", size: 1, digest: null }] }])[0];
    expect(assetFor(noHash, "portable")).toBeUndefined();
    expect(assetFor(rs[1], "installer")?.name).toContain("setup");
    expect(assetFor(rs[4], "installer")).toBeDefined();
  });

  it("tells a stable user about stable only", () => {
    const t = whatToTell(rs, "1.9.1", false);
    expect(t.primary?.version).toBe("2.0.0");
    expect(t.alsoOut).toBeNull();
    expect(relationLine(t.primary!, "1.9.1")).toBe("Stable · newer than your 1.9.1");
  });
  it("tells a beta user the newest of both tracks, and that stable is out too", () => {
    const t = whatToTell(rs, "2.0.0-beta.3", true);
    expect(t.primary?.version).toBe("2.1.0-beta.1");
    expect(t.alsoOut?.version).toBe("2.0.0");
    const only = whatToTell(rs.filter((r) => r.version !== "2.1.0-beta.1"), "2.0.0-beta.3", true);
    expect(only.primary?.version).toBe("2.0.0");
    expect(only.alsoOut).toBeNull();
  });
  it("is quiet when up to date, and skipped versions stay quiet", () => {
    expect(whatToTell(rs, "2.1.0-beta.1", true).primary).toBeNull();
    expect(whatToTell(rs, "2.0.0", false).primary).toBeNull();
    expect(whatToTell(rs, "1.9.1", false, ["2.0.0"]).primary).toBeNull();
    expect(whatToTell(rs, "9.0.0", true).primary).toBeNull();
  });

  it("What's new: a stable jump lists stable releases and folds the betas between", () => {
    const r = rangeFor(rs, "1.9.1", rs[1]);
    expect(r.relation).toBe("newer");
    expect(r.shown.map((x) => x.version)).toEqual(["2.0.0"]);
    expect(r.folded.map((x) => x.version)).toEqual(["2.0.0-beta.3", "2.0.0-beta.2", "2.0.0-beta.1"]);
  });
  it("What's new: a beta jump lists every release between", () => {
    const r = rangeFor(rs, "2.0.0-beta.1", rs[0]);
    expect(r.shown.map((x) => x.version)).toEqual(["2.1.0-beta.1", "2.0.0", "2.0.0-beta.3", "2.0.0-beta.2"]);
    expect(r.folded).toEqual([]);
  });
  it("Recommended only when the important fix applies to your version", () => {
    expect(rangeFor(rs, "2.0.0-beta.3", rs[1]).recommended).toHaveLength(1);
    expect(rangeFor(rs, "2.0.0-beta.1", rs[1]).recommended).toHaveLength(0); // the bug came in beta.2
  });
  it("going back: the target alone, and what you would leave", () => {
    const st = rs.find((x) => x.version === "1.9.1")!;
    const r = rangeFor(rs, "2.0.0-beta.3", st);
    expect(r.relation).toBe("older");
    expect(r.shown).toEqual([st]);
    expect(r.leaving.map((x) => x.version)).toEqual(["2.0.0-beta.3", "2.0.0-beta.2", "2.0.0-beta.1"]);
  });
  it("says when GitHub's list may not reach back to your version", () => {
    const many: Release[] = Array.from({ length: 20 }, (_, i) => ({ ...rs[1], version: `3.${20 - i}.0`, tag: `v3.${20 - i}.0` }));
    expect(rangeFor(many, "1.0.0", many[0]).truncated).toBe(true);
    expect(rangeFor(rs, "1.9.1", rs[1]).truncated).toBe(false);
  });
});

describe("the notice", () => {
  const rs = parseReleases(FEED);
  const base: UpdateState = { releases: rs, checkedAt: 1, checking: false, checkError: null, info: null, progress: null, ready: null, error: null, noticed: {}, skipped: [], dialog: null };
  it("shows once per version; a Recommended one comes back once after 3 days", () => {
    const v = rs[1];
    expect(noticeVisible(base, v, false)).toBe(true);
    const later = { ...base, noticed: { [v.version]: { at: 0, times: 1 } } };
    expect(noticeVisible(later, v, false, 10 * 86400_000)).toBe(false);
    expect(noticeVisible(later, v, true, 10 * 86400_000)).toBe(true);
    expect(noticeVisible({ ...base, noticed: { [v.version]: { at: 0, times: 2 } } }, v, true, 10 * 86400_000)).toBe(false);
    expect(noticeVisible(later, v, true, 86400_000)).toBe(false);
  });
  it("stays while a download runs or waits for the restart", () => {
    expect(noticeVisible({ ...base, progress: { version: "2.0.0", received: 1, total: 2 } }, null, false)).toBe(true);
    expect(noticeVisible({ ...base, ready: { version: "2.0.0", when: "" } }, null, false)).toBe(true);
    expect(noticeVisible(base, null, false)).toBe(false);
  });
});
