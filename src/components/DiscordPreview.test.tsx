import { describe, expect, it } from "vitest";
import { mmss, viewOf } from "./DiscordPreview";
import type { DiscordStatus } from "../lib/types";

// Card discord-status T32, T34, T59, T62, C2: the preview draws the record the frame is made from.
const base: DiscordStatus = { enabled: true, connected: true, details: "", state: "" };
const rec = { name: "Aiming.Pro", details: "Clipping with Lastshot", state: null, start: 1000, largeImage: "https://x.example/a.png", largeText: "Aiming.Pro", smallImage: "https://x.example/ls.png", smallText: "Lastshot", button: null };

describe("the preview frame", () => {
  it("is the record when the status carries one: title, lines, pictures, the start", () => {
    const v = viewOf({ ...base, record: rec, details: "other", startedUnix: 5 }, false)!;
    expect([v.name, v.details, v.start, v.big, v.small, v.smallText]).toEqual(["Aiming.Pro", "Clipping with Lastshot", 1000, "https://x.example/a.png", "https://x.example/ls.png", "Lastshot"]);
  });
  it("a record with no name is Lastshot's own; no lines = no card", () => {
    expect(viewOf({ ...base, record: { ...rec, name: null } }, false)!.name).toBe("Lastshot");
    expect(viewOf({ ...base, record: { ...rec, details: null } }, false)).toBeNull();
    expect(viewOf({ ...base, record: null }, false)).toBeNull();
  });
  it("a picture that is not an address is never drawn as a source (the square falls back to Lastshot's)", () => {
    const v = viewOf({ ...base, record: { ...rec, largeImage: "lastshot", smallImage: "lastshot" } }, true)!;
    expect(v.big).toMatch(/^https:/);
    expect(v.small).toBeNull();
  });
  it("without a record the fields draw it, with the process start as the timer", () => {
    const v = viewOf({ ...base, details: "Clipping with Lastshot", gameName: "Moonlit Run", startedUnix: 77, gameIcon: true, icon: "https://x.example/m.png" }, true)!;
    expect([v.name, v.start, v.big, v.smallText]).toEqual(["Moonlit Run", 77, "https://x.example/m.png", "Lastshot Pro"]);
  });
  it("the clock is Discord's", () => {
    expect([mmss(65), mmss(7493)]).toEqual(["1:05", "2:04:53"]);
  });
});
