import { describe, expect, it } from "vitest";
import { prettyAppName } from "./audio";

describe("prettyAppName", () => {
  it("names apps the way people know them", () => {
    expect(prettyAppName("valorant-win64-shipping.exe")).toBe("Valorant");
    expect(prettyAppName("brave.exe")).toBe("Brave");
    expect(prettyAppName("ms-teams.exe")).toBe("Microsoft Teams");
    expect(prettyAppName("Widgets.exe")).toBe("Widgets");
    expect(prettyAppName("some_game-win64-shipping.exe")).toBe("Some Game");
    expect(prettyAppName(".exe")).toBe("");
  });
});
