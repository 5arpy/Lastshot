import { describe, expect, it } from "vitest";
import { alikeWords, matchesAll, searchWords } from "./ui";

describe("settings search", () => {
  it("needs every word, in any case", () => {
    expect(matchesAll("Keep clips under 50 GB", searchWords("CLIPS under"))).toBe(true);
    expect(matchesAll("Keep clips under 50 GB", searchWords("clips over"))).toBe(false);
    expect(matchesAll("anything", searchWords("   "))).toBe(true);
  });
  it("matches at the start of words only", () => {
    expect(matchesAll("Reset all…", searchWords("reset"))).toBe(true);
    expect(matchesAll("bitrate presets per game", searchWords("reset"))).toBe(false);
    expect(matchesAll("Move to the Recycle Bin", searchWords("recyc"))).toBe(true);
  });
  it("finds a setting by the word people use for it", () => {
    expect(matchesAll("Save replay shortcut", searchWords("hotkey"))).toBe(true);
    expect(matchesAll("Frame rate", searchWords("fps"))).toBe(true);
    expect(matchesAll("Microphone", searchWords("mic"))).toBe(true);
    expect(matchesAll("Encode with Auto NVIDIA AMD Intel CPU", searchWords("nvenc"))).toBe(true);
    expect(matchesAll("Only this maker's graphics card.", searchWords("gpu"))).toBe(true);
    // Short words don't pull in a whole group.
    expect(alikeWords("de")).toEqual(["de"]);
  });
});
