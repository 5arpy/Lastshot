import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { HUB_UNDO_MS, liveSteps, stepOf } from "./hubSettingsUndo";

const hub = readFileSync("src/components/SnipHub.tsx", "utf8");

describe("hub Settings undo (T38)", () => {
  it("a change keeps its old values, an unchanged patch makes no step", () => {
    const s = stepOf({ bufferSeconds: 60, fps: 60 }, { bufferSeconds: 120, fps: 60 }, 1000);
    expect(s?.before).toEqual({ bufferSeconds: 60 });
    expect(s?.after).toEqual({ bufferSeconds: 120 });
    expect(stepOf({ fps: 60 }, { fps: 60 }, 1000)).toBeNull();
  });
  it("a step lives one minute", () => {
    const s = stepOf({ a: 1 }, { a: 2 }, 0)!;
    expect(liveSteps([s], HUB_UNDO_MS - 1)).toHaveLength(1);
    expect(liveSteps([s], HUB_UNDO_MS)).toHaveLength(0);
  });
  it("the hub records every change and hands the history to the panel", () => {
    expect(hub).toContain("recordSettingsStep(");
    expect(hub).toContain("localHistory={history}");
  });
});

describe("hub Home and key labels (T37, T39)", () => {
  it("the page buttons open lastshot:// addresses, never a bare word", () => {
    expect(hub).toContain('home: "lastshot://home"');
    expect(hub).toContain("go(PAGE_OF[tab])");
    expect(hub).not.toMatch(/\bgo\("(home|clips|editor)"\)/);
  });
  it("a one-letter key reads (in the hub) and is never from anywhere", () => {
    expect(hub).toContain("(in the hub)");
    expect(hub).toContain("realGlobal");
  });
});
