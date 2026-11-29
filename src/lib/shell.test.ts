import { describe, expect, it } from "vitest";
import { cycleTab, insertIndex, myWindow, tabKind, tabTitle, type ShellLayout } from "./shell";
import { explorerAddress, explorerPlace, pageOf, pageTitle, readAddress } from "./pages";
import { isBrowserKey } from "./browserKeys";

describe("tabs", () => {
  it("cycles through a window's tabs, wrapping", () => {
    expect(cycleTab(["home", "clips", "editor"], "clips", 1)).toBe("editor");
    expect(cycleTab(["home", "clips", "editor"], "editor", 1)).toBe("home");
    expect(cycleTab(["home", "clips", "editor"], "home", -1)).toBe("editor");
    expect(cycleTab(["studio"], "studio", 1)).toBe("studio");
    expect(cycleTab([], "home", 1)).toBe("home");
  });

  it("finds where a dropped tab goes by tab middles", () => {
    const tabs: [number, number][] = [
      [0, 100],
      [100, 200],
      [200, 300],
    ];
    expect(insertIndex(tabs, 10)).toBe(0);
    expect(insertIndex(tabs, 60)).toBe(1);
    expect(insertIndex(tabs, 260)).toBe(3);
    expect(insertIndex([], 50)).toBe(0);
  });

  it("finds this window", () => {
    const l: ShellLayout = {
      tabs: {},
      windows: [
        { label: "main", tabs: ["home"], active: "home" },
        { label: "shell-1", tabs: ["editor", "studio"], active: "studio" },
      ],
    };
    expect(myWindow(l, "shell-1")?.active).toBe("studio");
    expect(myWindow(l, "shell-9")).toBeNull();
  });
});

describe("browser keys", () => {
  it("blocks reload, print, find, zoom, history and new windows", () => {
    for (const k of ["F5", "Ctrl+R", "Ctrl+Shift+R", "Ctrl+F5", "Ctrl+P", "Ctrl+U", "Ctrl+F", "F3", "Ctrl+G", "Ctrl+=", "Ctrl+-", "Ctrl+0", "Ctrl+N", "Ctrl+T", "Ctrl+W", "Ctrl+S", "Alt+Left", "Alt+Right"]) {
      expect(isBrowserKey(k, true, false), k).toBe(true);
    }
  });
  it("blocks devtools in release only", () => {
    expect(isBrowserKey("F12", true, false)).toBe(true);
    expect(isBrowserKey("Ctrl+Shift+I", true, false)).toBe(true);
    expect(isBrowserKey("F12", false, false)).toBe(false);
  });
  it("leaves typing and app keys alone", () => {
    expect(isBrowserKey("Ctrl+C", true, true)).toBe(false);
    expect(isBrowserKey("Ctrl+Z", true, false)).toBe(false);
    expect(isBrowserKey("Alt+Left", true, true)).toBe(false);
    expect(isBrowserKey("", true, false)).toBe(false);
  });
});

describe("pages and addresses", () => {
  const t = (address: string) => ({ address, history: [address], at: 0 });
  const l: ShellLayout = {
    windows: [{ label: "main", tabs: ["t1", "t2", "t3"], active: "t1" }],
    tabs: { t1: t("lastshot://home"), t2: t("D:\\v\\a.mp4"), t3: t("lastshot://settings/sound#mic") },
  };
  it("a tab is whatever page its address shows", () => {
    expect(tabKind("t1", l)).toBe("home");
    expect(tabKind("t2", l)).toBe("viewer");
    expect(tabTitle("t2", l)).toBe("a.mp4");
    expect(tabKind("t3", l)).toBe("settings");
    expect(pageOf("lastshot://settings/sound#mic")).toMatchObject({ kind: "settings", sub: "sound", hash: "mic" });
    expect(pageOf("D:\\Clips").kind).toBe("explorer");
    expect(pageOf("D:\\p\\x.lsproj").kind).toBe("editor");
    expect(pageOf("").kind).toBe("home");
    expect(pageTitle("D:\\")).toBe("Drive D:");
    expect(pageTitle("lastshot://clips/recent")).toBe("Recent");
  });
  it("maps explorer places to addresses and back", () => {
    for (const loc of [{ kind: "folder", path: "D:\\Clips\\cs2" }, { kind: "recent" }, { kind: "starred" }, { kind: "tag", tag: "funny one" }, { kind: "pc" }]) {
      expect(explorerPlace(explorerAddress(loc))).toEqual(loc);
    }
    expect(explorerPlace("lastshot://clips")).toBeNull();
    expect(explorerPlace("lastshot://home")).toBeNull();
  });
  it("reads what was typed", () => {
    expect(readAddress("lastshot://settings/shortcuts")).toEqual({ open: "lastshot://settings/shortcuts" });
    expect(readAddress('"D:\\Videos\\a b.mp4"')).toEqual({ open: "D:\\Videos\\a b.mp4" });
    expect(readAddress("d:/videos")).toEqual({ open: "d:\\videos" });
    expect(readAddress("C:")).toEqual({ open: "C:\\" });
    expect(readAddress("\\\\nas\\clips")).toEqual({ open: "\\\\nas\\clips" });
    expect(readAddress("file:///C:/a%20b.mkv")).toEqual({ open: "C:\\a b.mkv" });
    expect(readAddress("Settings")).toEqual({ open: "lastshot://settings" });
    expect(readAddress("export video")).toEqual({ text: "export video" });
  });
});
