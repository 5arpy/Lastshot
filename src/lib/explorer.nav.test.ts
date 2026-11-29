import { describe, expect, it } from "vitest";
import type { ClipMetadata } from "./types";
import { breadcrumb, isRoot, locText, parentOf, pathCrumbs, rootOf, sameLoc, starredClips, taggedClips, upOf } from "./explorer";

const ROOT = "C:\\Users\\U\\Videos\\Lastshot";
const clip = (path: string, ms: number, extra: Partial<ClipMetadata> = {}) =>
  ({ path, file_name: path.slice(path.lastIndexOf("\\") + 1), title: "", tags: [], favorite: false, created_unix_ms: ms, size_bytes: 1, duration_seconds: 1, width: 1, height: 1, ...extra }) as unknown as ClipMetadata;

describe("navigation like File Explorer", () => {
  it("the path bar shows the real path and up goes to the parent", () => {
    const loc = { kind: "folder" as const, path: `${ROOT}\\Roblox\\Best` };
    expect(breadcrumb(loc, ROOT).map((c) => c.label)).toEqual(["C:", "Users", "U", "Videos", "Lastshot", "Roblox", "Best"]);
    expect(breadcrumb({ kind: "folder", path: "D:\\More clips\\x" }, ROOT).map((c) => c.label)).toEqual(["D:", "More clips", "x"]);
    expect(breadcrumb({ kind: "folder", path: "D:\\More clips\\x" }, ROOT)[1].loc).toEqual({ kind: "folder", path: "D:\\More clips" });
    expect(breadcrumb({ kind: "all" }, ROOT).map((c) => c.label)).toEqual(["Clips", "All clips"]);
    expect(breadcrumb({ kind: "pc" }, ROOT).map((c) => c.label)).toEqual(["This PC"]);
    expect(upOf(loc, ROOT)).toEqual({ kind: "folder", path: `${ROOT}\\Roblox` });
    expect(upOf({ kind: "folder", path: ROOT }, ROOT)).toEqual({ kind: "folder", path: "C:\\Users\\U\\Videos" });
    expect(upOf({ kind: "folder", path: "D:\\More clips" }, ROOT)).toEqual({ kind: "folder", path: "D:\\" });
    expect(upOf({ kind: "folder", path: "D:\\" }, ROOT)).toEqual({ kind: "pc" });
    expect(upOf({ kind: "pc" }, ROOT)).toBeNull();
    expect(upOf({ kind: "recent" }, ROOT)).toEqual({ kind: "folder", path: ROOT });
  });

  it("the path box is never empty", () => {
    expect(locText({ kind: "folder", path: ROOT })).toBe(ROOT);
    for (const l of [{ kind: "all" }, { kind: "recent" }, { kind: "starred" }, { kind: "pc" }, { kind: "tag", tag: "ace" }] as const) expect(locText(l).length).toBeGreaterThan(0);
  });

  it("drive roots and path pieces", () => {
    expect(rootOf("c:/Users/x")).toBe("c:\\");
    expect(rootOf("\\\\nas\\share\\a")).toBe("\\\\nas\\share");
    expect(isRoot("D:\\")).toBe(true);
    expect(isRoot("D:")).toBe(true);
    expect(isRoot("D:\\x")).toBe(false);
    expect(parentOf("D:\\x")).toBe("D:\\");
    expect(pathCrumbs("D:\\a\\b").map((c) => c.path)).toEqual(["D:\\", "D:\\a", "D:\\a\\b"]);
  });

  it("starred and tag places", () => {
    const list = [clip(`${ROOT}\\a.mp4`, 1, { favorite: true, tags: ["ace"] }), clip(`${ROOT}\\b.mp4`, 2, { tags: ["ace", "x"] }), clip(`${ROOT}\\c.mp4`, 3)];
    expect(starredClips(list).length).toBe(1);
    expect(taggedClips(list, "ace").length).toBe(2);
    expect(sameLoc({ kind: "tag", tag: "a" }, { kind: "tag", tag: "b" })).toBe(false);
  });
});
