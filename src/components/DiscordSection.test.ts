import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Card discord-status T15: the preview draws the frame's words (src-tauri/src/discord_card.rs), never its own variant.
const card = readFileSync("src-tauri/src/discord_card.rs", "utf8");
const section = readFileSync("src/components/DiscordSection.tsx", "utf8");
const preview = readFileSync("src/components/DiscordPreview.tsx", "utf8");
const konst = (src: string, kw: string, name: string) => new RegExp(`${kw} ${name}(?:: &str)? = "([^"]*)"`).exec(src)?.[1];

describe("Discord preview words equal the frame's", () => {
  it("the corner icon says what the frame's small text says", () => {
    expect(konst(preview, "export const", "SMALL_TEXT")).toBe(konst(card, "pub const", "SMALL_TEXT"));
    expect(konst(preview, "export const", "SMALL_TEXT_PRO")).toBe(konst(card, "pub const", "SMALL_TEXT_PRO"));
  });
  it("the stub's frames use the frame's lines", () => {
    const stub = readFileSync("src/stub/discord.ts", "utf8");
    for (const c of ["CLIPPING", "RECORDING"]) expect(stub).toContain(`"${konst(card, "pub const", c)}"`);
  });
  it("the section never says 'Using Lastshot'", () => {
    expect(section).not.toContain("Using Lastshot");
  });
});

// T36, T39: the line for a game with no card of ours says what replayState.ts says (the pill, Home and Settings agree).
import { noCardWords } from "./DiscordSection";
import { replayStatus } from "../lib/replayState";
describe("the no-card sentence follows replayState", () => {
  const st = (state: string, extra: Record<string, unknown> = {}) => replayStatus({ state, ring_frames: 0, buffered_seconds: 0, privacy_active: false, last_error: null, notice: null, ...extra } as never);
  it("off, paused with its reason, not working with its reason", () => {
    expect(noCardWords("Valorant", st("idle"))).toContain("the instant replay is off");
    expect(noCardWords("Valorant", st("buffering", { privacy_active: true }))).toContain("paused: No game is in front (Pause outside games), so nothing is shown");
    expect(noCardWords("Valorant", st("error", { last_error: "No encoder" }))).toContain("not working: No encoder");
  });
  it("on says the card goes out", () => {
    expect(noCardWords("Valorant", st("buffering"))).toContain("goes out within a second");
  });
});
