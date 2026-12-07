/**
 * Stub of the Discord status (card discord-status T1): the eight states Settings > Discord status shows, switched live
 * by a journey with `eval window.__stubDiscord('game')` (kept across `reload`). The words are the frame's
 * (src-tauri/src/discord_card.rs: CLIPPING, RECORDING, PAUSED).
 */
import type { DiscordStatus } from "../lib/types";
import { keep, on } from "./core";

export const DISCORD_STATES = ["game", "own-card", "detected", "none", "closed", "refused", "recording", "replay-off", "refused-pid", "away", "away-hidden", "sdk-only", "last-front", "idle", "idle-recording", "idle-away"] as const;
export type DiscordState = (typeof DISCORD_STATES)[number];

// A local picture (no network: the driver has none): a square, so the preview draws it as Discord does.
const AIMING = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128"><rect width="128" height="128" rx="24" fill="#c0392b"/><circle cx="64" cy="64" r="34" fill="none" stroke="#fff" stroke-width="8"/><circle cx="64" cy="64" r="8" fill="#fff"/></svg>');
const LASTSHOT = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128"><rect width="128" height="128" rx="24" fill="#5865f2"/><path d="M40 36h48v56H40z" fill="#fff"/></svg>');

/** The record discord_card::card makes (RECORD lines of progress/shots/discord-status-b/frame-bytes-record-pc2.txt): what the frame is built from. */
export interface StubRecord { name: string | null; details: string; state: string | null; start: number; largeImage: string; largeText: string; smallImage: string | null; smallText: string | null; button: null | { label: string; url: string } }
const started = Math.floor(Date.now() / 1000) - 754;
const record = (name: string, details: string, icon: string, state: string | null = null): StubRecord => ({ name, details, state, start: started, largeImage: icon || LASTSHOT, largeText: name, smallImage: icon ? LASTSHOT : null, smallText: icon ? "Lastshot" : null, button: null });
type Frame = DiscordStatus & { record?: StubRecord | null };
/** discord_card::idle_card: no name, so Discord shows Lastshot as the title; the lines say what Lastshot is doing. */
const idleRecord = (details: string, state: string | null = null): StubRecord => ({ name: null, details, state, start: 0, largeImage: LASTSHOT, largeText: "Lastshot", smallImage: null, smallText: null, button: null });
const base: Frame = { enabled: true, connected: true, details: "", state: "", game: false, gameName: "", gameExe: "", icon: "", gameIcon: false, learned: [] };

const frames: Record<DiscordState, Frame> = {
  // A listed game, in front: the card in the user's words.
  game: { ...base, why: "it holds the mouse while you play", card: "ours", game: true, gameName: "Aiming.Pro", gameExe: "aimingpro.exe", details: "Clipping with Lastshot", icon: AIMING, gameIcon: true, record: record("Aiming.Pro", "Clipping with Lastshot", AIMING) },
  // The game sends its own card: Lastshot's line goes beside it.
  "own-card": { ...base, why: "Discord knows it as a game", card: "second", game: true, gameName: "Aiming.Pro", gameExe: "aimingpro.exe", details: "Clipping with Lastshot", icon: AIMING, gameIcon: true, ownCard: "its Discord app is in its exe", startedUnix: Math.floor(Date.now() / 1000) - 754, record: record("Aiming.Pro", "Clipping with Lastshot", AIMING) },
  // Found by how it played (not on any list): learned, named as written.
  detected: { ...base, game: true, gameName: "Moonlit Run", gameExe: "moonlitrun.exe", details: "Clipping with Lastshot", icon: "", gameIcon: false, learned: ["moonlitrun.exe"], record: record("Moonlit Run", "Clipping with Lastshot", "") },
  // No game: nothing is sent.
  none: { ...base },
  // Discord is not running.
  closed: { ...base, connected: false },
  // Discord turned the status down.
  refused: { ...base, game: true, gameName: "Aiming.Pro", gameExe: "aimingpro.exe", details: "Clipping with Lastshot", icon: AIMING, gameIcon: true, refused: "the activity was not accepted (code 4000)", record: record("Aiming.Pro", "Clipping with Lastshot", AIMING) },
  "refused-pid": { ...base, game: true, gameName: "Aiming.Pro", gameExe: "aimingpro.exe", details: "Clipping with Lastshot", icon: AIMING, gameIcon: true, refused: "pid refused", refusedKey: "pid", record: record("Aiming.Pro", "Clipping with Lastshot", AIMING) },
  // Valorant: ships Discord's SDK but shows no details of its own (T74): Lastshot's card is on.
  "sdk-only": { ...base, why: "it is installed in Riot Games", card: "ours", game: true, gameName: "Valorant", gameExe: "valorant-win64-shipping.exe", details: "Clipping with Lastshot", icon: AIMING, gameIcon: true, ownCard: false, cardWhy: "Valorant: shows no details of its own, so Lastshot's card is on", record: record("Valorant", "Clipping with Lastshot", AIMING) },
  // A browser is in front; the game played last is kept (T81, T83).
  "last-front": { ...base, why: "it is installed in Riot Games", card: "ours", game: true, lastFront: true, cardWhy: "Valorant: shows no details of its own, so Lastshot's card is on", gameName: "Valorant", gameExe: "valorant-win64-shipping.exe", details: "Clipping with Lastshot", icon: AIMING, gameIcon: true, record: record("Valorant", "Clipping with Lastshot", AIMING) },
  // Away with "Away" under the game (the user's choice).
  away: { ...base, game: true, gameName: "Aiming.Pro", gameExe: "aimingpro.exe", details: "Clipping with Lastshot", state: "Away", icon: AIMING, gameIcon: true, away: true, card: "ours", record: record("Aiming.Pro", "Clipping with Lastshot", AIMING, "Away") },
  // Away with the card taken down (the default): nothing is sent.
  "away-hidden": { ...base, game: true, gameName: "Aiming.Pro", gameExe: "aimingpro.exe", away: true, card: "away", record: null },
  // No game, "Also show Lastshot when no game runs" on: the title is Lastshot, the lines say what it does.
  idle: { ...base, card: "idle", details: "Replay on, ready to clip", record: idleRecord("Replay on, ready to clip") },
  "idle-recording": { ...base, card: "idle", details: "Recording", record: idleRecord("Recording") },
  "idle-away": { ...base, card: "idle", away: true, details: "Replay on, ready to clip", state: "Away", record: idleRecord("Replay on, ready to clip", "Away") },
  recording: { ...base, game: true, gameName: "Aiming.Pro", gameExe: "aimingpro.exe", details: "Recording with Lastshot", icon: AIMING, gameIcon: true, record: record("Aiming.Pro", "Recording with Lastshot", AIMING) },
  // A game runs but the instant replay is off and nothing records: nothing is sent.
  "replay-off": { ...base, why: "it is installed in Riot Games", card: "none", game: true, gameName: "Aiming.Pro", gameExe: "aimingpro.exe" },
};

const kept = keep<DiscordState>("discord", () => "game");

(window as unknown as { __stubDiscord?: (s?: DiscordState) => DiscordState }).__stubDiscord = (s) => {
  if (s && (DISCORD_STATES as readonly string[]).includes(s)) kept.set(s);
  return kept.get();
};

on({
  get_discord_status: () => ({ ...frames[kept.get()] }),
  // "Try again": sends the card now and answers the status it leaves (the frame of the state the journey set).
  retry_discord: () => ({ ...frames[kept.get()] }),
});

// The hub's Settings shows every category at once: what the other sections ask for on opening, answered quietly.
on({
  encoder_caps: () => ({ codecs: [{ codec: "h264", hardware: ["nvenc"], software: true }], sessions: 3 }),
  fresh_backups: () => [],
  resource_guard_status: () => null,
  recorder_health: () => null,
  cli_info: () => ({ exe: "Lastshot.exe", flags: [{ flag: "--save-replay", what: "Save the instant replay" }] }),
  preview_record_file_name: ({ template }) => String(template ?? "").replace(/\{[^}]*\}/g, "x"),
  snip_cancel: () => undefined,
});

// What get_discord_status answers now (a journey reads the picture and the record from it).
(window as unknown as { __stubDiscordFrame?: () => Frame }).__stubDiscordFrame = () => ({ ...frames[kept.get()] });
