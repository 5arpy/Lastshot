import { beforeEach, describe, expect, it } from "vitest";
import { _resetSharingLog, clearSharingLog, recordShared, setSharingLog, sharedAt, sharedCount } from "./shareLog";

const mem = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k), clear: () => mem.clear() };
beforeEach(() => {
  mem.clear();
  _resetSharingLog();
});

describe("share log", () => {
  it("remembers a path (any slash, any case), can be cleared and turned off", () => {
    recordShared(["C:/Clips/A.mp4"], 5);
    expect(sharedAt("c:/CLIPS/a.mp4")).toBe(5);
    expect(sharedCount()).toBe(1);
    clearSharingLog();
    expect(sharedAt("C:/Clips/A.mp4")).toBeUndefined();
    setSharingLog(false);
    recordShared(["C:/x.mp4"]);
    expect(sharedCount()).toBe(0);
    setSharingLog(true);
    recordShared(["C:/x.mp4"]);
    expect(sharedCount()).toBe(1);
  });
});
