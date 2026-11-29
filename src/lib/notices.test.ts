import { describe, expect, it } from "vitest";
import { addNotice, MAX_NOTICES, unreadErrors, withCount, type Notice } from "./notices";

const n = (title: string, tone: Notice["tone"] = "ok", at = 1000) => ({ tone, title, at });

describe("notifications list", () => {
  it("ten notices with two errors: all ten are listed, newest first", () => {
    let l: Notice[] = [];
    for (let i = 0; i < 10; i++) l = addNotice(l, n(`n${i}`, i === 3 || i === 7 ? "err" : "ok", 1000 + i * 100_000), i);
    expect(l.length).toBe(10);
    expect(l[0].title).toBe("n9");
    expect(unreadErrors(l)).toBe(2);
  });
  it("keeps the last 50", () => {
    let l: Notice[] = [];
    for (let i = 0; i < 60; i++) l = addNotice(l, n(`n${i}`, "ok", i * 100_000), i);
    expect(l.length).toBe(MAX_NOTICES);
    expect(l[0].title).toBe("n59");
  });
  it("a repeat collapses into a count and is unread again", () => {
    let l = addNotice([], n("Copied"), 1);
    l = addNotice(l, n("Copied", "ok", 2000), 2);
    l = addNotice(l, n("Copied", "ok", 3000), 3);
    expect(l.length).toBe(1);
    expect(withCount(l[0].title, l[0].count)).toBe("Copied ×3");
    expect(addNotice(l, n("Copied", "ok", 500_000), 4).length).toBe(2);
  });
});
