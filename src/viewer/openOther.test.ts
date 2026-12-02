import { describe, expect, it } from "vitest";
import { askPlan, isProgram } from "./openOther";
import { DEFAULT_PREFS, readPrefs } from "./prefs";

describe("opening a file in another app", () => {
  it("asks by default, with a don't-ask box", () => {
    expect(askPlan("notes.pdf", DEFAULT_PREFS)).toEqual({ ask: true, skippable: true });
  });
  it("does not ask for documents once turned off", () => {
    expect(askPlan("notes.pdf", { askOther: false }).ask).toBe(false);
  });
  it("always asks for programs and scripts, without the box", () => {
    for (const n of ["setup.exe", "a.MSI", "x.bat", "x.cmd", "x.ps1", "x.vbs", "x.js", "x.scr", "x.lnk", "x.com"]) {
      expect(isProgram(n)).toBe(true);
      expect(askPlan(n, { askOther: false })).toEqual({ ask: true, skippable: false });
    }
    expect(isProgram("clip.mp4")).toBe(false);
  });
});

describe("leaving the viewer tab", () => {
  it("keeps playing by default and validates the stored value", () => {
    expect(DEFAULT_PREFS.leaveTab).toBe("play");
    const mem = (v: unknown) => ({ getItem: () => JSON.stringify(v), setItem: () => undefined });
    expect(readPrefs(mem({ leaveTab: "pause" })).leaveTab).toBe("pause");
    expect(readPrefs(mem({ leaveTab: "nonsense" })).leaveTab).toBe("play");
    expect(readPrefs(mem({ askOther: false })).askOther).toBe(false);
    expect(readPrefs(mem({})).askOther).toBe(true);
  });
});
