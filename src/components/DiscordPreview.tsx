import { useEffect, useState, type ReactNode } from "react";
import { lastshot } from "../lib/bridge";
import { replayStatus } from "../lib/replayState";
import type { AppSettings, DiscordCard, DiscordStatus, ReplayStatus } from "../lib/types";

/** The words under the small icon when you hover it (src-tauri/src/discord_card.rs: SMALL_TEXT, SMALL_TEXT_PRO). */
export const SMALL_TEXT = "Lastshot";
export const SMALL_TEXT_PRO = "Lastshot Pro";

/** Whether this is the Pro edition (the corner icon says "Lastshot Pro" there). */
export function usePro(): boolean {
  const [pro, setPro] = useState(false);
  useEffect(() => {
    let alive = true;
    lastshot
      .aboutInfo()
      .then((i) => alive && setPro(/pro/i.test(i?.edition ?? "")))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);
  return pro;
}

/** The status as Settings reads it, every 2 s while `on`. */
export function useStatus(on: boolean): DiscordStatus | null {
  const [s, setS] = useState<DiscordStatus | null>(null);
  useEffect(() => {
    if (!on) return;
    let alive = true;
    const read = () => lastshot.getDiscordStatus().then((v) => alive && setS(v)).catch(() => {});
    read();
    const t = window.setInterval(read, 2000);
    return () => {
      alive = false;
      window.clearInterval(t);
    };
  }, [on]);
  return s;
}

/** The instant replay as every other surface reads it (replayState.ts), every 2 s while `on`. */
function useReplay(on: boolean): ReplayStatus | null {
  const [r, setR] = useState<ReplayStatus | null>(null);
  useEffect(() => {
    if (!on) return;
    let alive = true;
    const read = () =>
      lastshot
        .getStats()
        .then((v) => alive && setR(replayStatus(v)))
        .catch(() => {});
    read();
    const t = window.setInterval(read, 2000);
    return () => {
      alive = false;
      window.clearInterval(t);
    };
  }, [on]);
  return r;
}

/** Why a running game has no card of ours now, in words that follow replayState.ts (the pill, Home and this line say the same). */
export function noCardWords(name: string, replay: ReplayStatus | null): string {
  const why = replay?.reason ? ": " + replay.reason.replace(/\.$/, "") : "";
  if (!replay || replay.phase === "off") return `${name} is running, but the instant replay is off and nothing is recording, so nothing is shown.`;
  if (replay.phase === "paused") return `${name} is running, but the instant replay is paused${why}, so nothing is shown until it goes on.`;
  if (replay.phase === "failed" || replay.phase === "recovering") return `${name} is running, but the instant replay is not working${why}, so nothing is shown.`;
  return `${name} is running; the card goes out within a second.`;
}

/** Discord's own clock: m:ss, h:mm:ss from an hour. */
export const mmss = (secs: number) => {
  const m = Math.floor(secs / 60);
  return m >= 60 ? `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}:${String(secs % 60).padStart(2, "0")}` : `${m}:${String(secs % 60).padStart(2, "0")}`;
};

// Lastshot's picture, local: what a square shows when its address does not load (never an empty square).
const LS_SQUARE = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 96 96"><rect width="96" height="96" rx="18" fill="#5865f2"/><circle cx="48" cy="48" r="22" fill="none" stroke="#fff" stroke-width="7"/><circle cx="48" cy="48" r="6" fill="#fff"/></svg>');
const LASTSHOT_CDN = "https://cdn.discordapp.com/app-icons/1577036021420400852/012c149f192c5ac2c5c842ac288f7623.png?size=64";

/** A picture that falls back to Lastshot's own when its address does not load (T34: the square is always a picture). */
function Pic({ src, alt, title, className }: { src: string; alt: string; title?: string; className: string }) {
  const [bad, setBad] = useState(false);
  useEffect(() => setBad(false), [src]);
  return <img src={bad ? LS_SQUARE : src} alt={alt} title={title} className={className} onError={() => setBad(true)} />;
}

/** One frame as Discord draws it: what the record holds, else the fields the status carries. */
export interface View {
  name: string;
  details: string;
  state: string;
  start: number;
  big: string;
  small: string | null;
  smallText: string;
}

const isUrl = (u?: string | null): u is string => !!u && /^(https:\/\/|data:image\/)/.test(u);

/** The frame from `status.record` (U5: one record makes the frame); the fields are the fallback for a build that does not send it. */
export function viewOf(s: DiscordStatus, pro: boolean): View | null {
  const corner = pro ? SMALL_TEXT_PRO : SMALL_TEXT;
  const r: DiscordCard | null | undefined = s.record;
  if (r) {
    const details = r.details ?? "";
    if (!details && !r.state) return null;
    return {
      name: r.name || "Lastshot",
      details,
      state: r.state ?? "",
      start: r.start || 0,
      big: isUrl(r.largeImage) ? r.largeImage : LASTSHOT_CDN,
      small: isUrl(r.smallImage) ? r.smallImage : null,
      smallText: r.smallText || corner,
    };
  }
  if (!s.details) return null;
  const game = !!s.gameIcon && !!s.icon;
  return {
    name: s.gameName || "Lastshot",
    details: s.details,
    state: s.ownCard ? "" : s.state,
    start: s.startedUnix || 0,
    big: game ? s.icon! : LASTSHOT_CDN,
    small: s.gameIcon ? LASTSHOT_CDN : null,
    smallText: corner,
  };
}

/** The green gamepad and the clock, ticking from the frame's start (an Alt+Tab never resets it: the start is the process's). */
function Clock({ start }: { start: number }) {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    if (!start) return;
    const t = window.setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
    return () => window.clearInterval(t);
  }, [start]);
  if (!start || now < start) return null;
  return (
    <span className="flex items-center gap-1 text-[12px] font-medium text-[#23a559]" data-testid="discord-clock">
      <svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true" fill="currentColor">
        <path d="M7 6h10a5 5 0 0 1 4.9 4.1l.9 5.3a3 3 0 0 1-5 2.7L16 16H8l-2.8 2.1a3 3 0 0 1-5-2.7l.9-5.3A5 5 0 0 1 7 6Zm1 3v1.5H6.5V12H8v1.5h1.5V12H11v-1.5H9.5V9H8Zm8.2.6a1 1 0 1 0 0 2 1 1 0 0 0 0-2Zm2 2a1 1 0 1 0 0 2 1 1 0 0 0 0-2Z" />
      </svg>
      {mmss(now - start)}
      <span className="sr-only"> elapsed</span>
    </span>
  );
}

/** Friends' profile card, as Discord draws it (refs 07 and 09): "Playing", the big square with the corner icon, the title in bold, two lines, the clock. */
function ProfileCard({ v, ghost, testid }: { v: View; ghost?: boolean; testid: string }) {
  return (
    <span className="my-1 flex w-full max-w-[340px] min-w-0 flex-col gap-1.5 rounded-lg border border-line bg-surface-2 p-2.5" data-testid={testid}>
      <span className="flex items-center justify-between text-[11px] font-semibold text-ink-2">
        Playing<span aria-hidden="true">···</span>
      </span>
      <span className="flex min-w-0 items-center gap-2.5">
        <span className="relative inline-block h-14 w-14 shrink-0" data-testid="discord-big">
          <Pic src={v.big} alt="" className="h-14 w-14 rounded-lg object-cover" />
          {v.small && <Pic src={v.small} alt={v.smallText} title={v.smallText} className="absolute -bottom-1 -right-1 h-6 w-6 rounded-full object-cover ring-2 ring-surface-2" />}
        </span>
        <span className="flex min-w-0 flex-1 flex-col leading-snug">
          <span className="truncate text-[13px] font-semibold text-ink">{v.name}</span>
          {v.details && <span className={`truncate text-[12px] ${ghost ? "italic text-ink-3" : "text-ink-2"}`}>{v.details}</span>}
          {v.state && <span className="truncate text-[12px] text-ink-2">{v.state}</span>}
          <Clock start={v.start} />
        </span>
      </span>
    </span>
  );
}

/** The member list line (ref 10): a small gamepad and "Playing <the title>". */
function MemberLine({ name }: { name: string }) {
  return (
    <span className="mt-0.5 flex items-center gap-1.5 text-[12px] text-ink-2" data-testid="discord-member-line">
      <svg width="13" height="13" viewBox="0 0 24 24" aria-hidden="true" fill="#23a559">
        <path d="M7 6h10a5 5 0 0 1 4.9 4.1l.9 5.3a3 3 0 0 1-5 2.7L16 16H8l-2.8 2.1a3 3 0 0 1-5-2.7l.9-5.3A5 5 0 0 1 7 6Z" />
      </svg>
      <span className="min-w-0 truncate">In the member list: “Playing {name}”.</span>
    </span>
  );
}

const hiddenCard = (settings: AppSettings, exe?: string) => !!exe && (settings.discordGameCards ?? []).find((c) => c.exe === exe.toLowerCase())?.card === "never";

const btn = "rounded-md border border-line bg-surface-2 px-2 py-1 text-ink hover:bg-surface-3 disabled:opacity-50";

/** "Try again": the card goes to Discord again now. */
function RetryButton() {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      className={`${btn} ml-1`}
      disabled={busy}
      data-testid="discord-retry"
      onClick={() => {
        setBusy(true);
        lastshot.retryDiscord().catch(() => {}).finally(() => setBusy(false));
      }}
    >
      Try again
    </button>
  );
}

/** "Turn on the instant replay" for the case a game runs but nothing would show. */
function ReplayButton({ settings }: { settings: AppSettings }) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      className={`${btn} ml-1`}
      disabled={busy}
      data-testid="discord-replay-on"
      onClick={() => {
        setBusy(true);
        lastshot.startBuffer(settings.bufferSeconds, settings.targetFps).catch(() => {}).finally(() => setBusy(false));
      }}
    >
      Turn on the instant replay
    </button>
  );
}

/** What friends see on your Discord profile right now, and whether Discord is there: the card drawn as Discord draws it, in words per case. */
export default function DiscordPreview({ on, settings, pro }: { on: boolean; settings: AppSettings; pro: boolean }) {
  const s = useStatus(on);
  const replay = useReplay(on);
  if (!on) return <>Off: Lastshot&apos;s line is hidden; Discord may still show the game itself.</>;
  if (!s) return <>Checking…</>;
  const v = viewOf(s, pro);
  const name = s.gameName || "the game";
  const own = !!s.ownCard;
  const second = !!settings.discordSecondCard;
  let now: ReactNode;
  if (s.card === "away") {
    now = (
      <span data-testid="discord-away-hidden">
        You are away{(settings.discordAwayMinutes ?? 0) > 0 ? ` (no keyboard, mouse or controller for ${settings.discordAwayMinutes} min)` : ""}: {s.game ? name : "Lastshot"} is off your profile, and comes back the moment you touch the PC.{" "}
      </span>
    );
  } else if (s.game && hiddenCard(settings, s.gameExe)) {
    now = <span data-testid="discord-hidden">You hid {name} from the card: nothing of Lastshot is shown while it runs. </span>;
  } else if (s.game && own && !second) {
    now = (
      <span data-testid="discord-own-card">
        {name} shows its own Discord card, so Lastshot stays out of it. Friends see the game&apos;s card alone.{typeof s.ownCard === "string" ? ` (${s.ownCard})` : ""}
      </span>
    );
  } else if (s.game && v) {
    // A second card: the game's own sits first (as it draws it, its lines are its own), ours under it (T33).
    const first: View | null = own ? { name: s.gameName || "the game", details: "its own card", state: "", start: s.startedUnix || v.start, big: s.icon && s.gameIcon ? s.icon : LASTSHOT_CDN, small: null, smallText: "" } : null;
    now = (
      <>
        {own && <span data-testid="discord-second-card">{name} shows its own Discord card; Lastshot&apos;s shows under it in your full profile. </span>}
        Friends see now:
        {first && <ProfileCard v={first} ghost testid="discord-card-game" />}
        <ProfileCard v={v} testid="discord-card" />
        <MemberLine name={first ? first.name : v.name} />
      </>
    );
  } else if (s.game && s.card === "waiting") {
    now = <span data-testid="discord-waiting">{name} is running; Lastshot waits 10 seconds for the game&apos;s own card before it shows a second one. </span>;
  } else if (s.game) {
    now = <span data-testid="discord-replay-off">{noCardWords(name, replay)} </span>;
  } else if (settings.discordShowIdle && v) {
    now = (
      <>
        Friends see now:
        <ProfileCard v={v} testid="discord-card" />
      </>
    );
  } else {
    now = <>Waiting for a game: nothing is shown until one runs.</>;
  }
  let link: ReactNode;
  if (!s.connected) link = <>Discord is not running; it shows up within 5 seconds of starting it.</>;
  else if (s.refusedKey === "pid") link = <span className="text-danger" data-testid="discord-refused">Discord did not take the game&apos;s id, so the card shows under Lastshot&apos;s name instead of {name}&apos;s.{s.refused ? ` (${s.refused})` : ""}</span>;
  else if (s.refusedKey === "payload") link = <span className="text-danger" data-testid="discord-refused">Discord turned this card down (code 4000): a line or picture on it was not accepted.{s.refused ? ` (${s.refused})` : ""}</span>;
  else if (s.refused) link = <span className="text-danger" data-testid="discord-refused">Discord turned the status down: {s.refused}</span>;
  else link = <>Discord is connected.{s.away && s.card !== "away" ? " The card says Away: your PC has been idle." : ""}</>;
  const retry = !s.connected || !!s.refused;
  return (
    <span data-testid="discord-preview">
      {now} {link}
      {s.game && s.card !== "away" && !v && !own && (!replay || replay.phase === "off") && !hiddenCard(settings, s.gameExe) && <ReplayButton settings={settings} />}
      {retry && <RetryButton />}
    </span>
  );
}
