import { describe, expect, it } from "vitest";
import { appScope, recordApp } from "./history/ops";
import { homeCan, homeSteps } from "./homeSteps";

describe("Home's undo keys", () => {
  it("step only the steps Home made, never one from another surface", () => {
    const cmd = { kind: "settings.patch", data: { before: { uiScale: 1 }, after: { uiScale: 1.5 } } };
    recordApp("Settings tab change", cmd, { noGroup: true });
    expect(appScope().canUndo).toBe(true);
    expect(homeCan("undo")).toBe(false);
    recordApp("Length 30 -> 60", { kind: "settings.patch", data: { before: { bufferSeconds: 30 }, after: { bufferSeconds: 60 } } }, { noGroup: true });
    homeSteps.add(appScope().tree.cur.id);
    expect(homeCan("undo")).toBe(true);
    expect(homeCan("redo")).toBe(false);
  });
});
