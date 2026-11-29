import { describe, expect, it } from "vitest";
import { clipSound, percentDb, problemKey, sourceLine, sourceProblem } from "./clipSound";
import type { SourceHealth } from "./types";

const ok = (o: Partial<SourceHealth> = {}): SourceHealth => ({ wanted: true, state: "ok", device: "Arctis", scope: "Everything you hear", note: null, ...o });

describe("clip sound summary", () => {
  it("reads clip volume in dB", () => {
    expect(percentDb(100)).toBe("0 dB");
    expect(percentDb(200)).toBe("+6.0 dB");
    expect(percentDb(50)).toBe("−6.0 dB");
    expect(percentDb(0)).toBe("muted");
  });

  it("says device, scope and volume when a source is fine", () => {
    const l = sourceLine("PC sound", ok(), 100);
    expect(l.tone).toBe("ok");
    expect(l.text).toBe("Arctis · everything you hear · 100% (0 dB)");
    expect(l.note).toBeNull();
  });

  it("gives the reason when a source is missing, muted or waiting", () => {
    const f = sourceLine("Microphone", ok({ state: "failed", note: "The mic you picked is unplugged" }), 100);
    expect(f.tone).toBe("err");
    expect(f.note).toBe("The mic you picked is unplugged");
    expect(sourceLine("Microphone", ok({ state: "muted", note: "Muted in clips" }), 100).tone).toBe("warn");
    expect(sourceLine("PC sound", ok({ state: "waiting", note: null }), 100).note).toBe("Not recorded right now");
  });

  it("an unwanted source is off, not a problem", () => {
    expect(sourceLine("Microphone", ok({ wanted: false, state: "off" }), 100).tone).toBe("off");
    expect(sourceProblem(ok({ wanted: false, state: "off" }))).toBeNull();
    expect(sourceProblem(ok({ state: "silent", note: "Spotify plays on the TV" }))).toBe("Spotify plays on the TV");
  });

  it("shows nothing while the engine is off or does not report", () => {
    expect(clipSound({ state: "idle", audio_sources: { pc: ok(), mic: ok() } }, 100, 100)).toBeNull();
    expect(clipSound({ state: "buffering" }, 100, 100)).toBeNull();
    expect(clipSound({ state: "buffering", audio_sources: { pc: ok(), mic: ok() } }, 100, 80)?.length).toBe(2);
  });

  it("the toast key changes only with a failure", () => {
    expect(problemKey({ pc: ok(), mic: ok() })).toBe("");
    expect(problemKey({ pc: ok(), mic: ok({ state: "failed", note: "x" }) })).toBe("mic:x");
    expect(problemKey({ pc: ok(), mic: ok({ state: "muted", note: "x" }) })).toBe("");
  });
});
