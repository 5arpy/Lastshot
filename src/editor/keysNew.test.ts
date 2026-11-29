import { describe, expect, it } from "vitest";
import { editorKeymap, type EditorActions } from "./keys";

const keymap = editorKeymap(new Proxy({} as EditorActions, { get: () => () => undefined }));
const keyOf = (label: string) => keymap.find((s) => s.label === label)?.keys;

describe("editor keys added for the small-things round", () => {
  it("Link has a key that is not the app's Go to bar (Ctrl+L)", () => {
    expect(keyOf("Link / unlink the selected clips (they move together)")).toBe("Shift+L");
    expect(keymap.some((s) => s.keys === "Ctrl+L")).toBe(false);
  });
  it("time entry, crop and the two panels have keys", () => {
    expect(keyOf("Go to a time (type it)")).toBe("Ctrl+G");
    expect(keyOf("Crop the clip")).toBe("Shift+C");
    expect(keyOf("Show / hide the media")).toBe("Alt+1");
    expect(keyOf("Show / hide the settings")).toBe("Alt+2");
  });
});
