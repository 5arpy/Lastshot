import { describe, expect, it } from "vitest";
import { workSentences } from "./quitWork";

describe("what running jobs tell a quit", () => {
  it("says nothing when no job runs", () => {
    expect(workSentences([])).toEqual([]);
    expect(workSentences([{ label: "Exporting", state: "done" }])).toEqual([]);
  });
  it("names a single job and its file", () => {
    expect(workSentences([{ label: "Exporting", detail: "holiday.mp4", state: "run" }])).toEqual(["Exporting (holiday.mp4) is still running. Quitting stops it."]);
  });
  it("counts several, names three", () => {
    const j = ["A", "B", "C", "D"].map((label) => ({ label, state: "run" }));
    expect(workSentences(j)).toEqual(["4 jobs are still running (A, B, C, …). Quitting stops them."]);
  });
});
