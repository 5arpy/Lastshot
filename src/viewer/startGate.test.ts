import { afterEach, describe, expect, it } from "vitest";
import { noteAsked, noteRestored, resetStartGate, restoredHere, waitsForUser } from "./startGate";

describe("startGate: restored tabs wait, opened files play", () => {
  afterEach(() => resetStartGate());
  it("a viewer mounting before the shell said what it restored waits (it is part of the restored layout)", () => {
    expect(waitsForUser("t2", "C:\\clips\\a.mp4")).toBe(true);
  });
  it("a file opened with Lastshot plays even as the first thing after start, also before the restore is known", () => {
    noteAsked("C:\\clips\\b.mp4");
    expect(waitsForUser("t2", "C:\\clips\\b.mp4")).toBe(false);
    noteRestored([["t2", "C:\\clips\\b.mp4"]]);
    expect(waitsForUser("t2", "C:\\Clips\\B.mp4")).toBe(false);
  });
  it("only the restored tab with its restored file waits", () => {
    noteRestored([["t2", "C:\\clips\\a.mp4"]]);
    noteRestored([["t3", "C:\\clips\\c.mp4"]]); // only the first call counts
    expect(waitsForUser("t2", "C:\\clips\\a.mp4")).toBe(true);
    expect(waitsForUser("t2", "C:\\clips\\next.mp4")).toBe(false);
    expect(waitsForUser("t3", "C:\\clips\\c.mp4")).toBe(false);
    expect(waitsForUser("t2", "")).toBe(false);
  });
  it("a restored tab stays a restored tab after the first click (comes back paused at its spot), an opened file does not", () => {
    noteRestored([["t1", "C:\\clips\\a.mp4"]]);
    expect(restoredHere("t1", "C:\\clips\\a.mp4")).toBe(true);
    expect(restoredHere("t1", "C:\\clips\\b.mp4")).toBe(false);
    expect(restoredHere("t2", "C:\\clips\\a.mp4")).toBe(false);
    noteAsked("C:\\clips\\a.mp4");
    expect(restoredHere("t1", "C:\\clips\\a.mp4")).toBe(false);
  });
});
