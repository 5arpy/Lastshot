import { describe, expect, it } from "vitest";
import { appAudioLabel, joinNames, micPatch, micSet, micWhat, normalizeAppAudio, pcSoundWhat, preview, shortDevice, toggleApp, toggleOutput } from "./recordSources";
import type { SourcesView } from "./types";

const VB = (n: string) => `${n} (VB-Audio Voicemeeter VAIO)`;
// The user's PC: VB3 the Windows default, Valorant on VB3, Discord on VB1 by its own pick, Voicemeeter on the headphones.
const vm: SourcesView = {
  outputs: [
    { id: "vb1", name: VB("VB1"), isDefault: false, db: -20, routerInput: true },
    { id: "vb3", name: VB("VB3"), isDefault: true, db: -12, routerInput: true },
    { id: "hp", name: "Headphones (Arctis Nova 7)", isDefault: false, db: -10, routerInput: false },
  ],
  apps: [
    { exe: "VALORANT-Win64-Shipping.exe", name: "Valorant", db: -12, outputs: ["vb3"] },
    { exe: "Discord.exe", name: "Discord", db: -20, outputs: ["vb1"] },
  ],
  mics: [],
  perApp: true,
  router: "Voicemeeter",
  routerOutputs: ["hp"],
};

describe("what clips record", () => {
  it("reads old one-app choices as lists, and an empty list as every output", () => {
    expect(normalizeAppAudio({ kind: "only", exe: "cs2.exe" })).toEqual({ kind: "apps", exes: ["cs2.exe"] });
    expect(normalizeAppAudio({ kind: "except", exe: "Discord.exe" })).toEqual({ kind: "allExcept", exes: ["Discord.exe"] });
    expect(normalizeAppAudio({ kind: "apps", exes: [] })).toEqual({ kind: "all" });
    expect(normalizeAppAudio({ kind: "outputs", ids: ["a", "a", " "] })).toEqual({ kind: "outputs", ids: ["a"] });
    expect(normalizeAppAudio(undefined)).toEqual({ kind: "all" });
  });

  it("names a choice the way the user says it", () => {
    expect(appAudioLabel({ kind: "all" })).toBe("Every output");
    expect(appAudioLabel({ kind: "outputs", ids: ["vb3", "vb1"] }, vm.outputs)).toBe("VB3 and VB1");
    expect(appAudioLabel({ kind: "outputs", ids: ["gone"] }, vm.outputs)).toBe("an unplugged output");
    expect(appAudioLabel({ kind: "outputs", ids: ["x", "y"] })).toBe("2 chosen outputs");
    expect(appAudioLabel({ kind: "apps", exes: ["VALORANT-Win64-Shipping.exe", "Discord.exe"] })).toBe("Only Valorant and Discord");
    expect(appAudioLabel({ kind: "allExcept", exes: ["Spotify.exe"] })).toBe("Every app except Spotify");
    expect(pcSoundWhat({ kind: "all" })).toBe("Every app, wherever it plays");
    expect(joinNames(["a", "b", "c", "d"])).toBe("a, b and 2 more");
  });

  it("keeps a generic device name readable", () => {
    expect(shortDevice(VB("VB3"))).toBe("VB3");
    expect(shortDevice("Speakers (Realtek(R) Audio)")).toBe("Speakers (Realtek(R) Audio)");
    expect(shortDevice("LG TV (NVIDIA High Definition Audio)")).toBe("LG TV");
  });

  it("every output hears every app wherever it plays, and says the router's copy is left out", () => {
    const p = preview({ kind: "all" }, vm);
    expect(p.apps.every((a) => a.inClip)).toBe(true);
    expect(p.notes.join(" ")).toMatch(/leaves Voicemeeter's copy out/);
  });

  it("Windows default only misses the app on VB1 and says where it plays", () => {
    const p = preview({ kind: "defaultOutput" }, vm);
    const d = p.apps.find((a) => a.exe === "Discord.exe")!;
    expect(d.inClip).toBe(false);
    expect(d.why).toBe("plays on VB1");
    expect(p.apps.find((a) => a.name === "Valorant")!.inClip).toBe(true);
  });

  it("chosen outputs: VB1 and the headphones record each app once (router copy left out)", () => {
    const p = preview({ kind: "outputs", ids: ["vb1", "hp"] }, vm);
    expect(p.apps.find((a) => a.name === "Discord")!.inClip).toBe(true);
    expect(p.apps.find((a) => a.name === "Valorant")!.inClip).toBe(false);
    expect(p.notes.join(" ")).toMatch(/copy out/);
  });

  it("a Windows without per-app sound records the default output and warns about doubles", () => {
    const old = { ...vm, perApp: false };
    expect(preview({ kind: "apps", exes: ["Discord.exe"] }, old).notes[0]).toMatch(/can't record app by app.*VB3/);
    const both = preview({ kind: "outputs", ids: ["vb1", "hp"] }, old);
    expect(both.notes.join(" ")).toMatch(/twice/);
  });

  it("only these apps lists who isn't running", () => {
    const p = preview({ kind: "apps", exes: ["Discord.exe", "obs64.exe"] }, vm);
    expect(p.waiting).toEqual(["OBS Studio"]);
    expect(p.apps.find((a) => a.name === "Valorant")!.why).toBe("not one of your apps");
  });

  it("a tick on an app keeps the kind of choice", () => {
    expect(toggleApp({ kind: "all" }, "Discord.exe", false)).toEqual({ kind: "allExcept", exes: ["Discord.exe"] });
    expect(toggleApp({ kind: "allExcept", exes: ["Discord.exe"] }, "Discord.exe", true)).toEqual({ kind: "all" });
    expect(toggleApp({ kind: "apps", exes: ["a.exe"] }, "b.exe", true)).toEqual({ kind: "apps", exes: ["a.exe", "b.exe"] });
    // Output choices bring an app in by adding where it plays.
    expect(toggleApp({ kind: "defaultOutput" }, "Discord.exe", true, vm)).toEqual({ kind: "outputs", ids: ["vb3", "vb1"] });
    expect(toggleApp({ kind: "outputs", ids: ["vb3"] }, "Discord.exe", true, vm)).toEqual({ kind: "outputs", ids: ["vb3", "vb1"] });
  });

  it("outputs toggle from the default one", () => {
    expect(toggleOutput({ kind: "defaultOutput" }, "vb1", true, vm.outputs)).toEqual({ kind: "outputs", ids: ["vb3", "vb1"] });
    expect(toggleOutput({ kind: "outputs", ids: ["vb3", "vb1"] }, "vb3", false, vm.outputs)).toEqual({ kind: "outputs", ids: ["vb1"] });
  });

  it("several mics: the list, else the one old pick, kept in step", () => {
    expect(micSet({ micDeviceId: null, micDeviceIds: [] })).toEqual(["default"]);
    expect(micSet({ micDeviceId: "usb", micDeviceIds: [] })).toEqual(["usb"]);
    expect(micSet({ micDeviceId: "usb", micDeviceIds: ["default", "usb"] })).toEqual(["default", "usb"]);
    expect(micPatch(["usb"])).toEqual({ micDeviceIds: [], micDeviceId: "usb" });
    expect(micPatch(["default", "usb"])).toEqual({ micDeviceIds: ["default", "usb"], micDeviceId: null });
    expect(micPatch([])).toEqual({ micDeviceIds: [], micDeviceId: null });
    expect(micWhat(["default"])).toBe("Your voice");
    expect(micWhat(["a", "b"], [{ id: "a", name: "USB Condenser Microphone" }, { id: "b", name: "Microphone (Arctis Nova 7)" }])).toBe("USB Condenser Microphone and Microphone (Arctis Nova 7)");
  });
});
