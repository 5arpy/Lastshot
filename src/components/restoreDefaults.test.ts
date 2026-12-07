import { describe, expect, it, vi, beforeEach } from "vitest";

const asks: { title: string; body: string }[] = [];
let answer = true;
vi.mock("../lib/confirm", () => ({ confirmAsk: async (o: { title: string; body: string }) => (asks.push(o), answer) }));
vi.mock("../lib/bridge", () => ({
  lastshot: { settingsDefaults: async () => ({ streamerMode: false, uiScale: 1, outputDir: "C:/default", profiles: [], profileMap: {}, notifyInfo: true }) },
  currentWindowLabel: () => "main",
}));

import { undoneLabel } from "../lib/settingNames";
import { restoreDefaults } from "./AppTools";
import { appScope, settingsApply } from "../lib/history/ops";
import { modulePrefs } from "../fileview/prefs";
import type { AppSettings } from "../lib/types";

const now = { streamerMode: true, uiScale: 1.5, outputDir: "D:/mine", profiles: [{ id: "p" }], profileMap: { a: "p" }, notifyInfo: false } as unknown as AppSettings;

beforeEach(() => {
  asks.length = 0;
  answer = true;
  modulePrefs.resetAll();
});

describe("Restore defaults (the Settings header)", () => {
  it("asks first, counts what changes, keeps folders and game profiles", async () => {
    const applied: unknown[] = [];
    const r = await restoreDefaults(now, async (p) => (applied.push(p), true));
    expect(asks).toHaveLength(1);
    expect(asks[0].body).toMatch(/^3 settings/);
    expect(r.status).toBe("done");
    const patch = applied[0] as Record<string, unknown>;
    expect(patch).toMatchObject({ streamerMode: false, uiScale: 1, notifyInfo: true });
    expect("outputDir" in patch).toBe(false);
    expect("profiles" in patch).toBe(false);
  });
  it("Undo puts the old values back", async () => {
    const applied: Record<string, unknown>[] = [];
    const r = await restoreDefaults(now, async (p) => (applied.push(p as Record<string, unknown>), true));
    if (r.status !== "done") throw new Error("not done");
    // One step "Restore defaults" in the Settings history (card T16); its Undo is that step, applied through the settings.
    expect(appScope().tree.cur.label).toBe("Restore defaults");
    settingsApply.patch = async (p) => void applied.push(p);
    expect(await r.undo()).toBe(true);
    settingsApply.patch = undefined;
    expect(appScope().canRedo).toBe(true);
    expect(applied[1]).toEqual({ streamerMode: true, uiScale: 1.5, notifyInfo: false });
    expect(undoneLabel("Restore defaults")).toBe("Restore defaults (3 settings)");
  });
  it("cancelling changes nothing", async () => {
    answer = false;
    const applied: unknown[] = [];
    expect((await restoreDefaults(now, async (p) => (applied.push(p), true))).status).toBe("cancelled");
    expect(applied).toHaveLength(0);
  });
  it("says so when everything is already at its default", async () => {
    const same = { streamerMode: false, uiScale: 1, notifyInfo: true } as unknown as AppSettings;
    expect((await restoreDefaults(same, async () => true)).status).toBe("none");
    expect(asks).toHaveLength(0);
  });
  it("also restores the viewer and file-list preferences, and Undo brings them back", async () => {
    modulePrefs.set({ openInPlace: false });
    const same = { streamerMode: false, uiScale: 1, notifyInfo: true } as unknown as AppSettings;
    const r = await restoreDefaults(same, async () => true);
    if (r.status !== "done") throw new Error("not done");
    expect(r.prefs).toBe(true);
    expect(modulePrefs.get().openInPlace).toBe(true);
    await r.undo();
    expect(modulePrefs.get().openInPlace).toBe(false);
  });
  it("a refused apply reports the failure and leaves the preferences alone", async () => {
    modulePrefs.set({ openInPlace: false });
    const r = await restoreDefaults(now, async () => false);
    expect(r.status).toBe("failed");
    expect(modulePrefs.get().openInPlace).toBe(false);
  });
});
