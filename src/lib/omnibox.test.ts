import { describe, expect, it } from "vitest";
import { arrange, commandMatches, firstPick, parseCommandText, pathRows, type OmniRow } from "./omnibox";
import type { Resolved } from "./pathResolve";

const row = (section: string, label: string, extra: Partial<OmniRow> = {}): OmniRow => ({ section, label, icon: "folder", run: () => undefined, ...extra });
const deps = { openFolder: () => undefined, openFile: () => undefined, canCreate: (p: string) => p.startsWith("D:"), createFolder: () => undefined, fileIcon: () => "file" };

describe("arrange", () => {
  it("puts sections in order and caps each", () => {
    const rows = [row("Commands", "c1"), row("Pages", "p1"), row("Folders", "f1"), ...Array.from({ length: 9 }, (_, i) => row("Folders", `x${i}`)), row("Search", "s")];
    const out = arrange(rows);
    expect(out.map((r) => r.section).filter((s, i, a) => a.indexOf(s) === i)).toEqual(["Folders", "Pages", "Commands"]);
    // "Search the PC" is the way out: it shows only when nothing else matched.
    expect(arrange([row("Search", "s")]).map((r) => r.label)).toEqual(["s"]);
    expect(out.filter((r) => r.section === "Folders")).toHaveLength(6);
  });
  it("never shows more than a screenful", () => {
    const rows = ["Folders", "In this folder", "Recent & pinned", "Files", "Pages", "Open tabs", "Commands", "Search"].flatMap((s) => Array.from({ length: 6 }, (_, i) => row(s, `${s}${i}`)));
    expect(arrange(rows).length).toBeLessThanOrEqual(16);
  });
  it("Enter skips offers and info lines", () => {
    expect(firstPick([row("Folders", "create", { soft: true }), row("Folders", "Documents")])).toBe(1);
    expect(firstPick([row("Folders", "info", { info: true })])).toBe(0);
  });
});

describe("commands", () => {
  const all = [
    { label: "Take a screenshot of an area", keys: "Ctrl+Shift+S", scope: "global" },
    { label: "Tab 1 in this window", keys: "Alt+1", scope: "global" },
    { label: "History: undo", keys: "Ctrl+Z", scope: "clips" },
  ];
  const name = (s: string) => s;
  it("a path or an unrelated word matches none: never the whole list", () => {
    expect(commandMatches(all, "documents/lastshot", name)).toEqual([]);
    expect(commandMatches(all, "zzz", name)).toEqual([]);
  });
  it("words match in any order; label starts rank first", () => {
    expect(commandMatches(all, "screenshot area", name).map((c) => c.label)).toEqual(["Take a screenshot of an area"]);
    expect(commandMatches(all, "tab", name)[0].label).toBe("Tab 1 in this window");
  });
  it("only an empty search lists everything", () => {
    expect(commandMatches(all, "", name)).toHaveLength(3);
  });
  it("'>' asks for commands", () => {
    expect(parseCommandText(">")).toEqual({ command: true, words: "" });
    expect(parseCommandText("  > shot")).toEqual({ command: true, words: "shot" });
    expect(parseCommandText("documents/lastshot")).toEqual({ command: false, words: "documents/lastshot" });
  });
});

describe("pathRows", () => {
  const res = (o: Partial<Resolved>): Resolved => ({ folders: [], files: [], ...o });
  const cand = (path: string, via?: string, dir = true) => ({ path, name: path.split("\\").pop()!, dir, score: 90, via, complete: `${path}\\` });
  it("folders, then files; pinned places under Recent & pinned", () => {
    const rows = pathRows(res({ folders: [cand("C:\\Users\\Me\\Documents\\Lastshot", "Documents"), cand("C:\\Pinned\\Lastshot", "pinned")], files: [cand("C:\\Users\\Me\\Documents\\a.md", "Documents", false)] }), deps);
    expect(rows.map((r) => r.section)).toEqual(["Folders", "Recent & pinned", "In this folder"]);
    expect(rows[0].complete).toBe("C:\\Users\\Me\\Documents\\Lastshot\\");
  });
  it("a missing folder offers to create it only inside the library, and never by Enter", () => {
    const inLib = pathRows(res({ missing: { parent: "D:\\Clips", parentName: "Clips", name: "new", rest: [] } }), deps);
    expect(inLib[0]).toMatchObject({ soft: true, hint: "Create new" });
    expect(inLib[0].info).toBeUndefined();
    const outside = pathRows(res({ missing: { parent: "C:\\Users\\Me\\Documents", parentName: "Documents", name: "new", rest: [] } }), deps);
    expect(outside[0]).toMatchObject({ soft: true, info: true });
    expect(outside[0].label).toContain("No folder named “new” in Documents");
  });
  it("a place that does not answer says so", () => {
    expect(pathRows(res({ unreachable: "\\\\nas\\clips" }), deps)[0].label).toContain("did not answer");
  });
});
