import { describe, expect, it } from "vitest";
import { popDeleted, pushDeleted } from "./deleteStack";

describe("hub delete undo stack", () => {
  it("takes back the newest first and keeps the rest", () => {
    let s = pushDeleted([], { paths: ["a"], name: "a" });
    s = pushDeleted(s, { paths: ["b"], name: "b" });
    const { item, rest } = popDeleted(s);
    expect(item?.name).toBe("b");
    expect(popDeleted(rest).item?.name).toBe("a");
    expect(popDeleted([]).item).toBeNull();
  });
  it("keeps only the last few", () => {
    let s: { paths: string[]; name: string }[] = [];
    for (let i = 0; i < 8; i++) s = pushDeleted(s, { paths: [String(i)], name: String(i) });
    expect(s.length).toBe(5);
    expect(s[0].name).toBe("3");
  });
});
