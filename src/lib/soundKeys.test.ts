import { describe, expect, it } from "vitest";
import { cycleList, keyClash, levelText, nextInList, resolveTarget, setKeys, stepVolume } from "./soundKeys";
import type { Endpoint, GuardSettings } from "./devices";

const ep = (id: string): Endpoint => ({ id, name: `Device ${id}`, flow: "render", isDefault: false });
const settings = (over: Partial<GuardSettings> = {}): GuardSettings =>
  ({
    micMuteHotkey: "",
    volUpHotkey: "",
    volDownHotkey: "",
    volMuteHotkey: "",
    outNextHotkey: "",
    inNextHotkey: "",
    ...over,
  }) as GuardSettings;

describe("volume steps (same as keys.rs)", () => {
  it("moves to the next multiple of the step", () => {
    expect(stepVolume(0.53, true, 5)).toBe(0.55);
    expect(stepVolume(0.55, true, 5)).toBe(0.6);
    expect(stepVolume(0.53, false, 5)).toBe(0.5);
    expect(stepVolume(0.5, false, 5)).toBe(0.45);
    expect(stepVolume(1, true, 5)).toBe(1);
    expect(stepVolume(0, false, 5)).toBe(0);
    expect(stepVolume(0.02, false, 5)).toBe(0);
    expect(stepVolume(0.98, true, 5)).toBe(1);
    expect(stepVolume(0.5, true, 0)).toBe(0.51);
    expect(stepVolume(0.5, true, 99)).toBe(0.75);
  });

  it("a long press walks the whole range", () => {
    let v = 0;
    let n = 0;
    while (v < 1 && n < 100) {
      v = stepVolume(v, true, 5);
      n++;
    }
    expect([v, n]).toEqual([1, 20]);
    while (v > 0 && n < 200) {
      v = stepVolume(v, false, 2);
      n++;
    }
    expect(v).toBe(0);
  });
});

describe("target", () => {
  it("is the chosen app, else the one in front, never Lastshot", () => {
    expect(resolveTarget("discord.exe", "game.exe")).toEqual({ app: "discord.exe" });
    expect(resolveTarget("", "game.exe")).toEqual({ app: "game.exe" });
    expect(resolveTarget("", "Lastshot.exe")).toHaveProperty("none");
    expect(resolveTarget("  ", null)).toHaveProperty("none");
    expect(resolveTarget("spotify.exe", "lastshot.exe")).toEqual({ app: "spotify.exe" });
  });
});

describe("next device", () => {
  const connected = [ep("a"), ep("b"), ep("cable"), ep("c"), { ...ep("vm"), name: "Voicemeeter Input (VB-Audio)" }];
  const cables = new Set(["cable"]);
  it("goes through the listed devices in Windows order (stable), else every plain device", () => {
    expect(cycleList(["c", "gone", "a"], connected, cables).map((e) => e.id)).toEqual(["a", "c"]);
    expect(cycleList(["c"], connected, cables).map((e) => e.id)).toEqual(["a", "b", "c"]);
    expect(cycleList([], connected, cables)).toHaveLength(3);
  });
  it("wraps and never stays put", () => {
    const l = [ep("a"), ep("b"), ep("c")];
    expect(nextInList(l, "a")?.id).toBe("b");
    expect(nextInList(l, "c")?.id).toBe("a");
    expect(nextInList(l, "zzz")?.id).toBe("a");
    expect(nextInList(l, null)?.id).toBe("a");
    expect(nextInList([ep("a")], "a")).toBeNull();
    expect(nextInList([], "a")).toBeNull();
    expect(nextInList([ep("a")], "x")?.id).toBe("a");
  });
});

describe("words and clashes", () => {
  it("levels", () => {
    expect(levelText(0.45, false)).toBe("45%");
    expect(levelText(0.45, true)).toBe("Muted");
  });
  it("lists the keys that are set", () => {
    expect(setKeys(settings())).toEqual([]);
    expect(setKeys(settings({ volUpHotkey: "Ctrl+Alt+Up" }))).toEqual([["App volume up", "Ctrl+Alt+Up"]]);
  });
  it("finds a clash with another sound key or the mic key", () => {
    const s = settings({ volUpHotkey: "Ctrl+Alt+Up", micMuteHotkey: "Ctrl+Alt+M" });
    expect(keyClash(s, "volDownHotkey", "ctrl+alt+up")).toBe("App volume up");
    expect(keyClash(s, "volDownHotkey", "Ctrl+Alt+M")).toBe("Mute microphone");
    expect(keyClash(s, "volUpHotkey", "Ctrl+Alt+Up")).toBeNull();
    expect(keyClash(s, "volDownHotkey", "")).toBeNull();
  });
});

import { soundAccelFromEvent } from "./soundKeys";
describe("recording a key", () => {
  const ev = (key: string, mods: Partial<{ ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean }> = {}) => ({ key, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...mods });
  it("takes arrows with a modifier, and letters like Settings does", () => {
    expect(soundAccelFromEvent(ev("ArrowUp", { ctrlKey: true, altKey: true }))).toBe("Ctrl+Alt+Up");
    expect(soundAccelFromEvent(ev("End", { ctrlKey: true, altKey: true }))).toBe("Ctrl+Alt+End");
    expect(soundAccelFromEvent(ev("ArrowUp"))).toBeNull();
    expect(soundAccelFromEvent(ev("m", { ctrlKey: true, altKey: true }))).toBe("Ctrl+Alt+M");
    expect(soundAccelFromEvent(ev("m"))).toBeNull();
    expect(soundAccelFromEvent(ev("Escape"))).toBe("__cancel__");
  });
});
