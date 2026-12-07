import { describe, expect, it } from "vitest";
import { bytesPerSecond, clampFps, costNote, displaySize, layerView, measuredFps, parseMessage, parsePacket, regionOf } from "./live";

const packet = (w: number, h: number, seq: number, extra = 0) => {
  const b = new ArrayBuffer(16 + w * h * 4 + extra);
  const d = new DataView(b);
  d.setUint32(0, 0x3157564c, true);
  d.setUint32(4, w, true);
  d.setUint32(8, h, true);
  d.setUint32(12, seq, true);
  return b;
};

describe("live view packets", () => {
  it("reads a whole packet", () => {
    expect(parsePacket(packet(4, 2, 9))).toEqual({ w: 4, h: 2, seq: 9 });
  });
  it("refuses a short, long, empty or foreign one", () => {
    expect(parsePacket(packet(4, 2, 1, 1))).toBeNull();
    expect(parsePacket(packet(4, 2, 1).slice(0, 20))).toBeNull();
    expect(parsePacket(new ArrayBuffer(4))).toBeNull();
    const bad = packet(1, 1, 1);
    new DataView(bad).setUint32(0, 1, true);
    expect(parsePacket(bad)).toBeNull();
    expect(parsePacket(packet(0, 5, 1))).toBeNull();
  });
});

describe("live view messages", () => {
  it("tells a picture from a note and an error", () => {
    expect(parseMessage(packet(2, 2, 3))).toEqual({ kind: "frame", w: 2, h: 2, seq: 3 });
    expect(parseMessage({ kind: "error", text: "The screen is gone" })).toEqual({ kind: "error", text: "The screen is gone" });
    expect(parseMessage({ kind: "note", text: "x" })).toEqual({ kind: "note", text: "x" });
    expect(parseMessage({ kind: "other", text: "x" })).toBeNull();
    expect(parseMessage("nope")).toBeNull();
    expect(parseMessage(null)).toBeNull();
  });
  it("sizes the readback to what is on screen", () => {
    expect(displaySize(1920, 1080, 0.5, 1)).toEqual({ w: 960, h: 540 });
    expect(displaySize(400, 300, 2, 1.5)).toEqual({ w: 1200, h: 900 });
    expect(displaySize(10, 10, 0, 1)).toEqual({ w: 1, h: 1 });
  });
});

describe("live view cost", () => {
  it("clamps the frame rate", () => {
    expect(clampFps(0.2)).toBe(30);
    expect(clampFps(500)).toBe(60);
    expect(clampFps(12.4)).toBe(12);
  });
  it("says what a rate costs", () => {
    expect(bytesPerSecond(1000, 500, 30)).toBe(60_000_000);
    expect(costNote(1000, 500, 30)).toContain("57 MB/s");
    expect(costNote(100, 100, 5)).toContain("0.2 MB/s");
    expect(costNote(100, 100, 5)).toContain("still");
  });
  it("measures the real rate", () => {
    const t = Array.from({ length: 30 }, (_, i) => 1000 + i * 33);
    expect(measuredFps(t, 1990)).toBe(30);
    expect(measuredFps(t, 5000)).toBe(0);
  });
});

describe("drawing layer placement", () => {
  it("puts content (0,0) where the zoomed picture's corner is", () => {
    const v = { scale: 2, x: 300, y: 200, rot: 0, flipH: false, flipV: false };
    expect(layerView(v, { w: 100, h: 60 })).toEqual({ scale: 2, ox: 200, oy: 140 });
  });
  it("maps a snip area to desktop pixels", () => {
    expect(regionOf({ x: -1920, y: 0 }, { x: 100.4, y: 50.6, w: 640, h: 360 })).toEqual({ x: -1820, y: 51, w: 640, h: 360 });
  });
});
