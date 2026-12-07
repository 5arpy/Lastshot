import { describe, expect, it } from "vitest";
import { matchesAll, searchWords } from "./settingsSearch";
import { settingsCategory } from "./settingsCategories";
import { pageTitle } from "./pages";

// Card discord-status T21, T27: Settings finds the Discord status by every word a person types, and its address lands on the App page.
const ROW = "Show Lastshot on my Discord profile While you play a game, your Discord profile shows Playing the game with Clipping with Lastshot under it, like Medal. Also called Rich Presence or activity status. A game that shows its own Discord card keeps it alone unless you switch on the second card below.";
describe("Discord status in Settings", () => {
  it.each(["discord", "rich presence", "activity", "status", "playing", "medal", "hide", "presence", "activity status", "card mode", "game card", "sdk"])("search %s finds it", (q) => {
    expect(matchesAll(ROW, searchWords(q), "Discord status App")).toBe(true);
  });
  it("its address names the App page, in the page and in the tab title", () => {
    expect(settingsCategory("discord")).toBe("app");
    expect(pageTitle("lastshot://settings/discord")).toBe("Settings: App");
  });
});

// U8: the AFK setting is found by the words a person types for it.
const AWAY_ROW = "Stop showing my game when I am away from the keyboard (AFK) After this many minutes with no keyboard, mouse or controller input, your game leaves your Discord profile";
describe("the away (AFK) settings in Settings search", () => {
  it.each(["afk", "away", "idle", "inactive", "stop showing my game", "away from keyboard"])("search %s finds it", (q) => {
    expect(matchesAll(AWAY_ROW, searchWords(q), "Discord status App")).toBe(true);
  });
});
