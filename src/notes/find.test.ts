import { describe, expect, it } from "vitest";
import { replaceInText } from "./find";

describe("replace in a note", () => {
  it("replaces in text blocks only, any case, and can do just the nth", () => {
    const t = "Aim aim\n\n```lsclip\npath: D:\aim.mp4\n```\n\nlast AIM";
    const all = replaceInText(t, "aim", "dot");
    expect(all.n).toBe(3);
    expect(all.text).toContain("path: D:\aim.mp4");
    expect(all.text.startsWith("dot dot")).toBe(true);
    const one = replaceInText(t, "aim", "dot", 1);
    expect(one.n).toBe(1);
    expect(one.text.startsWith("Aim dot")).toBe(true);
    expect(replaceInText(t, "zzz", "x")).toEqual({ text: t, n: 0 });
  });
});
