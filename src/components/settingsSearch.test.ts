import { describe, expect, it } from "vitest";
import { alikeWords, matchesAll, rowSlug, searchWords, settingAddress } from "./ui";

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
  it("finds a row by the key written on it, typed with or without spaces", () => {
    const row = "Save replay CTRL+SHIFT+S Change in Shortcuts";
    expect(matchesAll(row, searchWords("Ctrl+Shift+S"))).toBe(true);
    expect(matchesAll(row, searchWords("ctrl + shift + s"))).toBe(true);
    expect(matchesAll(row, searchWords("shift+s"))).toBe(true);
    expect(matchesAll(row, searchWords("ctrl+alt+s"))).toBe(false);
    // The old shorthand still means the clip key.
    expect(searchWords("alt+c")).toEqual(["clip"]);
    expect(searchWords("alt c")).toEqual(["clip"]);
  });
  it("a row's link opens Settings at that row", () => {
    expect(settingAddress("app", "Interface size")).toBe("lastshot://settings/app#interface-size");
    expect(settingAddress("viewer", "Viewer: keep the screen awake")).toBe("lastshot://settings/viewer#viewer-keep-the-screen-awake");
    expect(rowSlug("Hide to the tray when closing")).toBe("hide-to-the-tray-when-closing");
  });
});
