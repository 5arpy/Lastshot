import { describe, expect, it } from "vitest";
import { patchRestartsEngine, quitQuestion, replayLength } from "./replayAsk";

describe("replayAsk", () => {
  it("says the length plainly", () => {
    expect(replayLength(35)).toBe("35 s");
    expect(replayLength(260)).toBe("4 min 20 s");
    expect(replayLength(300)).toBe("5 min");
    expect(replayLength(3900)).toBe("1 h 5 min");
  });
  it("knows which patches restart the engine", () => {
    const cur = { captureSource: { kind: "display" }, captureCursor: true };
    expect(patchRestartsEngine({ captureSource: { kind: "display" } }, cur)).toBe(false);
    expect(patchRestartsEngine({ captureSource: { kind: "window", exe: "a.exe" } }, cur)).toBe(true);
    expect(patchRestartsEngine({ captureCursor: false }, cur)).toBe(true);
    expect(patchRestartsEngine({ bufferSeconds: 60 }, cur)).toBe(false);
  });
  it("a frame rate, quality or Light recording change restarts the engine at once (what the chip says is what is recorded)", () => {
    const cur = { targetFps: 60, performanceMode: true, bitrateKbps: 12000, codec: "h264" };
    // 144 under the 60 fps cap records the same: nothing restarts.
    expect(patchRestartsEngine({ targetFps: 144 }, cur)).toBe(false);
    expect(patchRestartsEngine({ targetFps: 144, performanceMode: false }, cur)).toBe(true);
    expect(patchRestartsEngine({ targetFps: 30 }, cur)).toBe(true);
    expect(patchRestartsEngine({ bitrateKbps: 25000 }, cur)).toBe(true);
    expect(patchRestartsEngine({ hotkeySave: "Alt+X" }, cur)).toBe(false);
  });
  it("asks on quit only when something would be lost", () => {
    expect(quitQuestion(null, 5)).toBeNull();
    expect(quitQuestion(null, 260)?.canSave).toBe(true);
    const r = quitQuestion(125, 0);
    expect(r?.canSave).toBe(false);
    expect(r?.body).toContain("2 min 5 s");
  });
  it("asks when something else would end, and says that first", () => {
    const q = quitQuestion(null, 0, ["You are live. Quitting ends the stream."]);
    expect(q?.body).toBe("You are live. Quitting ends the stream.");
    expect(q?.canSave).toBe(false);
    expect(quitQuestion(null, 60, ["Live."])?.body.startsWith("Live. The replay")).toBe(true);
  });
});
