import { describe, expect, it } from "vitest";
import { sayValues, settingsLabel } from "./ops";
import { getScope } from "./scope";
import { isHistoryNote, recentSteps, undoTo } from "./panel";

// Card app-keys-after-click T15, R3: the app shows one history note at a time and replaces only those.
describe("history notes", () => {
  it("knows the notes the history writes", () => {
    for (const t of ["Undone: Volume 70 % -> 50 %", "Redone: Theme dark -> light", "Undid: Split", "Redid: Split", "Went to: Start", "Nothing to undo here", "Nothing to redo here", "In Settings now"]) expect(isHistoryNote(t)).toBe(true);
  });
  it("never takes an unrelated toast for one", () => {
    for (const t of ["Could not save the settings", "Instant replay restarted", "Clip saved", "Undo", "Saved in Settings", "Settings now open"]) expect(isHistoryNote(t)).toBe(false);
  });
});

describe("settings step names (T15)", () => {
  it("names one short value change with its values", () => {
    expect(settingsLabel(["bufferSeconds"], { bufferSeconds: 30 }, { bufferSeconds: 60 })).toBe("Replay length 30 -> 60");
    expect(settingsLabel(["streamerMode"], { streamerMode: false }, { streamerMode: true })).toBe("Streamer mode off -> on");
    expect(settingsLabel(["wheelPolicy"], { wheelPolicy: "volume" }, { wheelPolicy: "all" })).toBe("Mouse wheel volume -> all");
  });
  it("says a choice in its row's words once the row lists them (C3)", () => {
    sayValues("wheelPolicy", { volume: "Only the volume", all: "Every value" });
    expect(settingsLabel(["wheelPolicy"], { wheelPolicy: "volume" }, { wheelPolicy: "all" })).toBe("Mouse wheel only the volume -> every value");
  });
  it("names a long or many-key change without values", () => {
    expect(settingsLabel(["shortcuts"], { shortcuts: { a: 1 } }, { shortcuts: { a: 2 } })).toBe("Change shortcuts");
    expect(settingsLabel(["bufferSeconds", "targetFps"])).toBe("Change replay length and 1 more");
    expect(settingsLabel(["clipsDir"], { clipsDir: "C:\\a" }, { clipsDir: "C:\\b" })).toBe("Change clips dir");
  });
});

// Card T15, I3: the step list beside Undo lists the path newest first; a pick undoes it and every later step.
describe("step list (I3)", () => {
  it("lists the last steps newest first and a pick goes back to before it", async () => {
    const s = getScope<number>("test-steps", { title: "Test", kind: "state", rootState: 0 });
    let shown = 0;
    s.attach((v) => void (shown = v));
    s.record(0, 1, "One", { noGroup: true });
    s.record(1, 2, "Two", { noGroup: true });
    s.record(2, 3, "Three", { noGroup: true });
    const list = recentSteps(s, 10);
    expect(list.map((x) => [x.label, x.count])).toEqual([["Three", 1], ["Two", 2], ["One", 3]]);
    expect(recentSteps(s, 2).length).toBe(2);
    const r = await undoTo(s, list[1].id);
    expect(r.moved).toBe(2);
    expect(shown).toBe(1);
    expect(recentSteps(s, 10).map((x) => x.label)).toEqual(["One"]);
  });
});
