import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("title bar drops", () => {
  it("never makes the title bar an OS caption area (a real file drop would not reach the page)", () => {
    const css = readFileSync("src/index.css", "utf-8");
    const body = css.slice(css.indexOf(".drag-region"), css.indexOf(".no-drag"));
    expect(body.replace(/\/\*[\s\S]*?\*\//g, "")).not.toMatch(/app-region:\s*drag/);
  });
});
