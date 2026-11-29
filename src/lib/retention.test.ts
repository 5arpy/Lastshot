import { describe, expect, it, vi } from "vitest";
import { nudgeBlocked, parseNumOr } from "./numdraft";
import { retentionAllowed, retentionConfirmBody, retentionTightens } from "./retention";

const ask = (yes: boolean) => vi.fn(async (_o: { title: string; body: string; confirmLabel: string; danger: boolean }) => yes);
const prev = (count: number) => vi.fn(async () => ({ count }));

describe("Delete old clips: typed days", () => {
  it("0, a negative number and an empty field are Off with min 0; a non-number keeps the value", () => {
    expect(parseNumOr("0", 0, 3650, 0)).toBe(0);
    expect(parseNumOr("-5", 0, 3650, 0)).toBe(0);
    expect(parseNumOr("", 0, 3650, 0)).toBe(0);
    expect(parseNumOr("abc", 0, 3650, 0)).toBeNull();
    expect(parseNumOr("30", 0, 3650, 0)).toBe(30);
  });
  it("only a tighter or new rule asks", () => {
    expect(retentionTightens(0, 30)).toBe(true);
    expect(retentionTightens(90, 30)).toBe(true);
    expect(retentionTightens(30, 90)).toBe(false);
    expect(retentionTightens(30, 0)).toBe(false);
    expect(retentionTightens(0, 0)).toBe(false);
  });
  it("Off and looser rules save without asking or counting", async () => {
    const p = prev(5);
    const a = ask(false);
    expect(await retentionAllowed(30, 0, p, a)).toBe(true);
    expect(await retentionAllowed(30, 90, p, a)).toBe(true);
    expect(p).not.toHaveBeenCalled();
    expect(a).not.toHaveBeenCalled();
  });
  it("a rule that moves nothing saves without asking", async () => {
    const a = ask(false);
    expect(await retentionAllowed(0, 30, prev(0), a)).toBe(true);
    expect(a).not.toHaveBeenCalled();
  });
  it("a rule that would move clips asks once with the count; Cancel keeps the old value", async () => {
    const a = ask(false);
    expect(await retentionAllowed(0, 7, prev(12), a)).toBe(false);
    expect(a).toHaveBeenCalledTimes(1);
    expect(a.mock.calls[0][0].body).toContain("12 clips older than 7 days");
    expect(await retentionAllowed(0, 7, prev(12), ask(true))).toBe(true);
  });
  it("a failed preview still asks, without a count", async () => {
    const a = ask(false);
    expect(await retentionAllowed(0, 7, async () => { throw new Error("x"); }, a)).toBe(false);
    expect(a).toHaveBeenCalledTimes(1);
  });
  it("singular wording", () => {
    expect(retentionConfirmBody(1, 1)).toContain("1 clip older than 1 day to");
  });
  it("the arrows and wheel never step up from Off, but do from a typed number", () => {
    expect(nudgeBlocked(true, 0, 0, 1)).toBe(true);
    expect(nudgeBlocked(true, 5, 0, 1)).toBe(false);
    expect(nudgeBlocked(true, 0, 0, -1)).toBe(false);
    expect(nudgeBlocked(false, 0, 0, 1)).toBe(false);
  });
});

import { osResetPlan } from "./osHotkeys";
describe("Reset all keys: clash check", () => {
  const defaults = { hotkeySave: "Alt+F10", hotkeyRecord: "Alt+F9", hotkeyPause: "Alt+F8" };
  it("takes a default no kept key holds, skips one a save key or a stuck screenshot key holds", () => {
    const cur = { hotkeySave: "Ctrl+1", hotkeyRecord: "Alt+F9", hotkeyPause: "Ctrl+2" };
    const p = osResetPlan(cur, defaults, ["alt+f10", "Ctrl+9"]);
    expect(p.patch).toEqual({ hotkeyPause: "Alt+F8" });
    expect(p.old).toEqual({ hotkeyPause: "Ctrl+2" });
    expect(p.clashed).toEqual([{ field: "hotkeySave", accel: "Alt+F10" }]);
    expect(osResetPlan(cur, defaults, []).clashed).toEqual([]);
  });
});
