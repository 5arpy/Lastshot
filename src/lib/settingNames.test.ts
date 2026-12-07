import { describe, expect, it } from "vitest";
import { rememberSettingName, settingName, undoneLabel } from "./settingNames";
import { settingsLabel } from "./history/ops";

describe("setting names", () => {
  it("names a switch as the row shows it, with its state; Undo reads the state it went back to", () => {
    rememberSettingName("performanceMode", "Light recording for games");
    const l = settingsLabel(["performanceMode"], { performanceMode: false }, { performanceMode: true });
    expect(l).toBe("Light recording for games off -> on");
    expect(undoneLabel(l)).toBe("Light recording for games on -> off");
    // A value in the row's words with spaces reverses whole; a label from before this run is left as it was.
    expect(undoneLabel(settingsLabel(["targetFps"], { targetFps: 60 }, { targetFps: 120 }))).toBe("Frame rate 120 -> 60");
    expect(undoneLabel("Streamer mode on -> off")).toBe("Streamer mode on -> off");
    // A label that only ends in a switch's state still flips.
    expect(undoneLabel("Light recording for games on")).toBe("Light recording for games off");
  });
  it("falls back to the field's words and leaves a non-switch alone", () => {
    expect(settingName("someNewField")).toBe("Some new field");
    expect(undoneLabel("Frame rate")).toBe("Frame rate");
    expect(settingsLabel(["someNewField"], { someNewField: [1] }, { someNewField: [2] })).toBe("Change some new field");
    expect(settingsLabel(["a", "b", "c"], { a: 1, b: 2, c: 3 })).toBe("Change A and 2 more");
  });
});
