import { describe, expect, it } from "vitest";
import { appPlace, ownPickHelp } from "./appPlace";
import type { AppView } from "./devices";

const ids = ["vb1", "vb3", "spk"];
const app = (p: Partial<AppView>): AppView => ({ exe: "Discord.exe", pids: [1], playing: false, recording: false, volume: 1, mute: false, peak: 0, outputNow: "vb3", outputsNow: ["vb3"], inputNow: null, output: null, input: null, pref: null, solo: false, ...p });

describe("one truth: a playing app is shown where its sound is (2026-12-06, 'says everything is on vb1')", () => {
  it("Windows' stale setting says VB1, the game plays on VB3 (the default): the box says VB3's default, with why", () => {
    const p = appPlace(app({ exe: "VALORANT-Win64-Shipping.exe", playing: true, routed: "vb1", outputsNow: ["vb3"], ownPicks: ["vb3"] }), ids, "vb3", false);
    expect(p.value).toBe(null);
    expect(p.why).toBe("default");
    expect(p.routeIgnored).toBe("vb1");
    expect(p.own).toEqual([]);
  });
  it("an app that picks its own device inside (Discord on VB3, Windows says VB1, default speakers): the box says VB3", () => {
    const p = appPlace(app({ playing: true, routed: "vb1", outputsNow: ["vb3"], ownPicks: ["vb3"] }), ids, "spk", false);
    expect(p.value).toBe("vb3");
    expect(p.why).toBe("app");
    expect(p.lagging).toEqual([]);
  });
  it("right after a move made here, the new route shows with 'moves at its next sound'", () => {
    const p = appPlace(app({ playing: true, routed: "vb1", outputsNow: ["vb3"] }), ids, "spk", false, true);
    expect(p.value).toBe("vb1");
    expect(p.why).toBe("moving");
  });
  it("names each reason", () => {
    expect(appPlace(app({ playing: true, routed: "vb1", outputsNow: ["vb1"] }), ids, "spk", false).why).toBe("windows");
    expect(appPlace(app({ playing: true, routed: "vb1", output: { id: "vb1", name: "VB1" }, outputsNow: ["vb1"] }), ids, "spk", false).why).toBe("rule");
    expect(appPlace(app({ playing: true, outputsNow: ["spk"] }), ids, "spk", false).why).toBe("default");
  });
  it("a move is 'just moved' for 8 s only", async () => {
    const { noteMove, justMoved } = await import("./appPlace");
    noteMove("Discord.exe", 1000);
    expect(justMoved("discord.exe", 5000)).toBe(true);
    expect(justMoved("discord.exe", 9500)).toBe(false);
  });
});

describe("where the row says an app plays", () => {
  it("shows the route at once, not the session that is still open (Discord VB3 -> VB1)", () => {
    const p = appPlace(app({ output: { id: "vb1", name: "VB1" }, routed: "vb1" }), ids, "spk", false);
    expect(p.value).toBe("vb1");
    expect(p.lagging).toEqual(["vb3"]);
  });
  it("shows a rule before Windows reports it", () => {
    expect(appPlace(app({ output: { id: "vb1", name: "VB1" } }), ids, "spk", false).value).toBe("vb1");
  });
  it("shows Windows' own setting changed outside Lastshot, and says the rule differs", () => {
    const p = appPlace(app({ output: { id: "vb1", name: "VB1" }, routed: "vb3" }), ids, "spk", false);
    expect(p.value).toBe("vb3");
    expect(p.ruleDiffers).toBe("vb1");
    expect(p.lagging).toEqual([]);
  });
  it("a refused move shows where it really plays", () => {
    expect(appPlace(app({ output: { id: "vb1", name: "VB1" }, outputsNow: ["spk"] }), ids, "spk", true).value).toBe("spk");
  });
  it("an app on two outputs where one is the route picks its own device: no 'lagging' line", () => {
    const p = appPlace(app({ routed: "vb1", outputsNow: ["vb1", "vb3"], ownPicks: ["vb3"] }), ids, "spk", false);
    expect(p.own).toEqual(["vb3"]);
    expect(p.lagging).toEqual([]);
    expect(p.value).toBe("vb1");
  });
  it("an unplugged route keeps its place (the box says not connected)", () => {
    expect(appPlace(app({ output: { id: "gone", name: "X" }, routed: "gone" }), ids, "spk", false).value).toBe("gone");
  });
  it("names the fix per kind of app", () => {
    expect(ownPickHelp("Discord.exe", "Discord").how).toContain("Voice & Video");
    expect(ownPickHelp("obs64.exe", "OBS").who).toContain("OBS");
    expect(ownPickHelp("game.exe", "Game").how).toContain("Default");
  });
});
