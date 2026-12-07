import { useEffect, useRef, useState } from "react";
import { lastshot } from "../lib/bridge";
import type { AppSettings, DiscordGameCard, DiscordStatus } from "../lib/types";
import DiscordPreview, { SMALL_TEXT, SMALL_TEXT_PRO, useStatus, usePro } from "./DiscordPreview";
import PresetOrCustom from "./PresetOrCustom";
import { Choice, Row, Section, Toggle, useFoldEsc } from "./ui";

/** The settings the Discord section owns ("Reset this section" puts these back). */
export const DISCORD_KEYS = ["discordPresence", "discordShowButton", "discordShowIdle", "discordSecondCard", "discordGames", "discordNotGames", "discordLearned", "discordGameCards", "discordAwayMinutes", "discordAwayMode", "discordHideToastsStreaming"];

export { SMALL_TEXT, SMALL_TEXT_PRO, noCardWords } from "./DiscordPreview";


const btn = "rounded-md border border-line bg-surface-2 px-2 py-1 text-ink hover:bg-surface-3 disabled:opacity-50";

/** The game's name on its chip: a click opens its card row (Lastshot on its card, line, name); a dot says it has its own settings. */
function EditChip({ exe, cards, editing, onEdit }: { exe: string; cards: DiscordGameCard[]; editing: string | null; onEdit: (e: string | null) => void }) {
  const c = cards.find((x) => x.exe === exe);
  const own = !!c && (c.card !== "automatic" || !!c.line || !!c.name || (!!c.away && c.away !== "automatic"));
  return (
    <button
      type="button"
      aria-expanded={editing === exe}
      title="Choose whether Lastshot is on its card, or give it its own name or line"
      className="hover:underline"
      onClick={() => onEdit(editing === exe ? null : exe)}
    >
      {exe}
      {own && <span aria-label="has its own card settings"> ●</span>}
    </button>
  );
}

/** While you are away, per game (U8): the global choice, or this game's own. */
export const AWAY_MODES: { id: NonNullable<DiscordGameCard["away"]>; label: string; title: string }[] = [
  { id: "automatic", label: "Like the setting", title: "Follows “When you are away” in this section" },
  { id: "keep", label: "Keep showing", title: "The card stays on while you are away from the keyboard (a game you leave running on purpose)" },
  { id: "away", label: "Show Away", title: "The second line says Away" },
  { id: "hide", label: "Hide", title: "Nothing is shown while you are away" },
];

const MODES: { id: DiscordGameCard["card"]; label: string }[] = [
  { id: "automatic", label: "Automatic" },
  { id: "always", label: "Always" },
  { id: "never", label: "Never" },
];

/** Why the choice does what it does (T77, T78), for this game when it is the one running now. */
export function cardModeWhy(mode: DiscordGameCard["card"], exe: string, found: DiscordStatus | null): string {
  const now = !!found?.game && found.gameExe?.toLowerCase() === exe.toLowerCase();
  const name = now && found?.gameName ? found.gameName : "";
  if (mode === "never") return "Nothing of Lastshot shows on this game's card. Lastshot still keeps it as the game you played, so another app in front does not change your card.";
  if (mode === "always") return "Lastshot's card is on, even if the game shows its own card: it covers it, with the game's name and the line under it.";
  if (!name) return "Lastshot's card is on unless the game shows details of its own on Discord (its own Discord app with a picture); then the game's card stays alone.";
  if (found?.cardWhy) return found.cardWhy.endsWith(".") ? found.cardWhy : `${found.cardWhy}.`;
  return found?.ownCard ? `${name}: shows its own card (${typeof found.ownCard === "string" ? found.ownCard : "it sends its own Discord card"}), so Lastshot stays out of it.` : `${name}: shows no details of its own, so Lastshot's card is on.`;
}

/** One game's card: Lastshot on it (Automatic, Always, Never), its own line under the name, its own name (T68, T78). Empty = the default; a row with nothing set is dropped. */
function GameRow({ exe, cards, onCards, onClose }: { exe: string; cards: DiscordGameCard[]; onCards: (c: DiscordGameCard[]) => void; onClose: () => void }) {
  const cur: DiscordGameCard = cards.find((x) => x.exe === exe) ?? { exe, card: "automatic", line: "", name: "", away: "automatic" };
  const curAway = cur.away ?? "automatic";
  const found = useStatus(true);
  const [line, setLine] = useState(cur.line);
  const [name, setName] = useState(cur.name);
  useEffect(() => {
    setLine(cur.line);
    setName(cur.name);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [exe]);
  const save = (next: DiscordGameCard) => {
    const rest = cards.filter((x) => x.exe !== exe);
    onCards(next.card !== "automatic" || next.line.trim() || next.name.trim() || (next.away && next.away !== "automatic") ? [...rest, { ...next, line: next.line.trim(), name: next.name.trim() }] : rest);
  };
  const field = "w-56 rounded-md border border-line bg-surface-2 px-2 py-1 text-ink placeholder:text-ink-3";
  return (
    <div className="flex w-full flex-col items-end gap-1.5 rounded-md border border-line bg-surface-2 p-2 text-xs text-ink-2" data-testid="discord-game-row" role="group" aria-label={`Card for ${exe}`}>
      <div className="flex items-center gap-2">
        <span className="text-ink">{exe}</span>
        <button type="button" className="underline hover:text-ink" onClick={onClose}>
          Close
        </button>
      </div>
      <div className="flex items-center gap-2" role="radiogroup" aria-label={`Lastshot on ${exe}'s card`}>
        Lastshot on this game's card
        {MODES.map((m) => (
          <button
            key={m.id}
            type="button"
            role="radio"
            aria-checked={cur.card === m.id}
            className={`rounded-md border px-2 py-1 ${cur.card === m.id ? "border-accent bg-surface-3 text-ink" : "border-line bg-surface-2 text-ink-2 hover:bg-surface-3"}`}
            onClick={() => save({ ...cur, card: m.id })}
          >
            {m.label}
          </button>
        ))}
      </div>
      <div className="max-w-md text-right text-ink-3" data-testid="discord-card-why">
        {cardModeWhy(cur.card, exe, found)}
      </div>
      <div className="flex items-center gap-2" role="radiogroup" aria-label={`While you are away from ${exe}`} data-testid="discord-game-away">
        While you are away
        {AWAY_MODES.map((m) => (
          <button
            key={m.id}
            type="button"
            role="radio"
            aria-checked={curAway === m.id}
            title={m.title}
            className={`rounded-md border px-2 py-1 ${curAway === m.id ? "border-accent bg-surface-3 text-ink" : "border-line bg-surface-2 text-ink-2 hover:bg-surface-3"}`}
            onClick={() => save({ ...cur, away: m.id })}
          >
            {m.label}
          </button>
        ))}
      </div>
      <label className="flex items-center gap-2">
        Line under the name
        <input
          className={field}
          value={line}
          maxLength={128}
          placeholder="Clipping with Lastshot"
          aria-label={`Line under the name for ${exe}`}
          onChange={(e) => setLine(e.target.value)}
          onBlur={() => line !== cur.line && save({ ...cur, line })}
          onKeyDown={(e) => e.key === "Enter" && (e.currentTarget as HTMLInputElement).blur()}
        />
      </label>
      <label className="flex items-center gap-2">
        Name on the card
        <input
          className={field}
          value={name}
          maxLength={128}
          placeholder="The name Lastshot found"
          aria-label={`Name on the card for ${exe}`}
          onChange={(e) => setName(e.target.value)}
          onBlur={() => name !== cur.name && save({ ...cur, name })}
          onKeyDown={(e) => e.key === "Enter" && (e.currentTarget as HTMLInputElement).blur()}
        />
      </label>
      <div className="max-w-md text-right text-ink-3">While you record, the second line still says “Recording with Lastshot” (“, paused” when paused). Blank, or the default words, gives the default card.</div>
    </div>
  );
}

/** Adds and removes the user's own games (and apps wrongly taken for one). */
function GameList({
  games,
  notGames,
  cards,
  onChange,
  onCards,
}: {
  games: string[];
  notGames: string[];
  cards: DiscordGameCard[];
  onChange: (games: string[], notGames: string[]) => void;
  onCards: (cards: DiscordGameCard[]) => void;
}) {
  const [apps, setApps] = useState<string[] | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const found = useStatus(true);
  const rootRef = useRef<HTMLDivElement>(null);
  useFoldEsc(!!editing, () => setEditing(null), rootRef);
  const fileRef = useRef<HTMLInputElement>(null);
  const norm = (e: string) => {
    const name = e.trim().toLowerCase().split(/[\\/]/).pop() ?? "";
    return name.endsWith(".exe") ? name : `${name}.exe`;
  };
  const add = (exe: string) => {
    const e = norm(exe);
    if (e.length <= 4) return;
    onChange(games.includes(e) ? games : [...games, e], notGames.filter((n) => n !== e));
    setApps(null);
  };
  const notAGame = (exe: string) => {
    const e = norm(exe);
    onChange(games.filter((g) => g !== e), notGames.includes(e) ? notGames : [...notGames, e]);
  };
  const openApps = () =>
    lastshot
      .listWindows()
      .then((ws) => {
        const seen = new Map<string, string>();
        for (const w of ws) {
          const e = (w.exe || "").toLowerCase();
          if (e && !/^lastshot/.test(e) && !seen.has(e)) seen.set(e, w.title ? `${w.exe} · ${w.title}` : w.exe);
        }
        setApps([...seen.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([e, label]) => `${e}\u0000${label}`));
      })
      .catch(() => setApps([]));
  const gameExe = found?.gameExe ?? "";
  const learned = (found?.learned ?? []).filter((e) => !games.includes(e) && !notGames.includes(e));
  return (
    <div ref={rootRef} className="flex flex-col items-end gap-1.5 text-right">
      {found?.gameName && found.game ? (
        <div className="text-xs text-ink-2" data-testid="discord-game-found">
          Playing now: <span className="text-ink">{found.gameName}</span>
          {found.lastFront && <span className="text-ink-3" data-testid="discord-game-last"> (last in front)</span>}
          {found.why && <span className="text-ink-3" data-testid="discord-game-why"> (found by: {found.why})</span>}{" "}
          {found.cardWhy && <div className="text-ink-3" data-testid="discord-card-why-now">{found.cardWhy}</div>}
          {gameExe && !games.includes(gameExe) && !notGames.includes(gameExe) && (
            <button type="button" className="mr-1 underline hover:text-ink" onClick={() => add(gameExe)} title="Keep this game in Your games, so it is found at once from now on">
              Add the game running now
            </button>
          )}
          {gameExe && !games.includes(gameExe) && !notGames.includes(gameExe) && (
            <button type="button" className="underline hover:text-ink" onClick={() => notAGame(gameExe)} title="This app is not a game: never show Clipping for it">
              Not a game
            </button>
          )}
        </div>
      ) : (
        <div className="text-xs text-ink-2">No game running right now.</div>
      )}
      {games.length > 0 && (
        <ul className="flex flex-wrap items-center justify-end gap-1 text-xs text-ink-2" aria-label="Your games">
          <li>Your games:</li>
          {games.map((g) => (
            <li key={g} className="flex items-center gap-1 rounded-md border border-line bg-surface-2 px-2 py-0.5 text-xs text-ink">
              <EditChip exe={g} cards={cards} editing={editing} onEdit={setEditing} />
              <button type="button" aria-label={`Remove ${g}`} title="Remove" className="text-ink-2 hover:text-ink" onClick={() => onChange(games.filter((x) => x !== g), notGames)}>
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
      {learned.length > 0 && (
        <ul className="flex flex-wrap items-center justify-end gap-1 text-xs text-ink-2" aria-label="Games Lastshot found">
          <li>Found by Lastshot:</li>
          {learned.map((g) => (
            <li key={g} className="flex items-center gap-1 rounded-md border border-dashed border-line bg-surface-2 px-2 py-0.5 text-xs text-ink" title="Found by Lastshot from how it played">
              <EditChip exe={g} cards={cards} editing={editing} onEdit={setEditing} />
              <button type="button" aria-label={`${g} is not a game`} title="Not a game" className="text-ink-2 hover:text-ink" onClick={() => notAGame(g)}>
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
      {editing && <GameRow exe={editing} cards={cards} onCards={onCards} onClose={() => setEditing(null)} />}
      <div className="flex flex-wrap justify-end gap-1.5">
        {apps === null ? (
          <button type="button" className={btn} onClick={openApps}>
            Add a running app…
          </button>
        ) : (
          <select
            aria-label="Add a running app as a game"
            autoFocus
            className={btn}
            value=""
            onChange={(e) => e.target.value && add(e.target.value)}
            onBlur={() => setApps(null)}
            onKeyDown={(e) => e.key === "Escape" && setApps(null)}
          >
            <option value="">{apps.length ? "Pick the game…" : "No app windows found"}</option>
            {apps.map((a) => {
              const [exe, label] = a.split("\u0000");
              return (
                <option key={exe} value={exe}>
                  {label.length > 70 ? `${label.slice(0, 69)}…` : label}
                </option>
              );
            })}
          </select>
        )}
        <button type="button" className={btn} onClick={() => fileRef.current?.click()}>
          Browse for .exe…
        </button>
        <input
          ref={fileRef}
          type="file"
          accept=".exe"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) add(f.name);
            e.target.value = "";
          }}
        />
      </div>
      {notGames.length > 0 && (
        <ul className="flex flex-wrap items-center justify-end gap-1 text-xs text-ink-2" aria-label="Not a game">
          <li>Not a game (never on the card):</li>
          {notGames.map((n) => (
            <li key={n} className="flex items-center gap-1 rounded-md border border-line bg-surface-2 px-2 py-0.5 text-ink">
              {n}
              <button type="button" aria-label={`Count ${n} as a game again`} title="Count it as a game again" className="text-ink-2 hover:text-ink" onClick={() => onChange(games, notGames.filter((x) => x !== n))}>
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Settings › App › Discord status: the Rich Presence switch and what it shows. */
export default function DiscordSection({
  settings,
  onChange,
  d,
}: {
  settings: AppSettings;
  onChange: (patch: Partial<AppSettings>) => void;
  /** The panel's "changed dot + reset" props for a setting key. */
  d: (key: string) => Record<string, unknown>;
}) {
  const on = settings.discordPresence !== false;
  const idle = !!settings.discordShowIdle;
  const second = !!settings.discordSecondCard;
  const away = (settings.discordAwayMinutes ?? 0) > 0;
  const pro = usePro();
  const ls = pro ? SMALL_TEXT_PRO : SMALL_TEXT;
  return (
    <Section
      id="discord"
      category="app"
      resetKeys={DISCORD_KEYS}
      title="Discord status"
      description={`While you play a game, your Discord profile shows “Playing <the game>” with “Clipping with ${ls}” (or “Recording with ${ls}”) under it and how long, like Medal. With no game running, nothing is shown. Also called Rich Presence or activity status.`}
    >
      <Row
        {...d("discordPresence")}
        label="Show Lastshot on my Discord profile"
        hint={
          <>
            <DiscordPreview on={on} settings={settings} pro={pro} />
            <br />
            Friends see “Playing &lt;your game&gt;” with the game&apos;s own icon and {ls}&apos;s in its corner, “Clipping with {ls}” and the time under it. A game that shows its own Discord card keeps it alone unless you switch on the second card below. Only the Discord app on this PC is told what you play. Discord&apos;s own switch (User Settings › Activity Privacy › Share my activity) still applies: off there hides everything. If “Playing {ls}” shows under Registered Games in Discord, remove it there: the game is what shows.
          </>
        }
      >
        <Toggle on={on} onClick={() => onChange({ discordPresence: !on })} label="Show Lastshot on my Discord profile" />
      </Row>
      <div className={on ? "" : "opacity-50"} aria-disabled={!on} data-testid="discord-rows" {...(on ? {} : { inert: true })}>
        <>
          <Row {...d("discordShowButton")} label="Show a “Get Lastshot” button" hint="A button on your status that opens the Lastshot download page. Discord shows it to your friends, never to you on your own profile.">
            <Toggle on={settings.discordShowButton !== false} onClick={() => onChange({ discordShowButton: settings.discordShowButton === false })} label="Show a Get Lastshot button" />
          </Row>
          <Row
            {...d("discordGames")}
            label="Your games"
            hint="Lastshot finds a game by where it is installed (Steam, Epic, GOG, Riot, Battle.net, EA, Ubisoft, Xbox), or by how it plays: in front filling its screen or locking the mouse. After about 15 seconds of play it remembers the game (dashed chips), so from then on it is found even while you sit in Discord, and after a restart. Add any game yourself from the apps running now, the game running now or by its .exe; if something was taken for a game by mistake, mark it Not a game."
          >
            <GameList
              games={settings.discordGames ?? []}
              notGames={settings.discordNotGames ?? []}
              cards={settings.discordGameCards ?? []}
              onChange={(games, notGames) => onChange({ discordGames: games, discordNotGames: notGames })}
              onCards={(cards) => onChange({ discordGameCards: cards })}
            />
          </Row>
          <Row
            {...d("discordSecondCard")}
            label="Also show Lastshot's own card when a game shows its own (friends see it in your full profile)"
            hint="Off (the default): a game that sends its own Discord card keeps it alone, and Lastshot says nothing. On: Lastshot's card covers the game's own card on your profile, with the game's name and “Clipping with Lastshot” under it, once the game's own card is up; friends see the game's own card in your full profile."
          >
            <Toggle on={second} onClick={() => onChange({ discordSecondCard: !second })} label="Also show Lastshot's own card when a game shows its own" />
          </Row>
          <Row {...d("discordShowIdle")} label="Also show Lastshot when no game runs" hint="Off: Lastshot shows only while you play a game. On: a card titled Lastshot also shows while the replay runs (it says “Replay on, ready to clip”) or you record (“Recording”) with no game.">
            <Toggle on={idle} onClick={() => onChange({ discordShowIdle: !idle })} label="Also show Lastshot when no game runs" />
          </Row>
          <Row
            {...d("discordAwayMinutes")}
            label="Stop showing my game when I am away from the keyboard (AFK)"
            hint="After this many minutes with no keyboard, mouse or controller input, your game leaves your Discord profile (or says Away, below), and comes back the moment you touch the PC. It never applies while you record, nor while another app fills the screen (a full-screen video or stream). Off: the game stays on your profile however long you are idle. One game can keep showing: click its name under Your games."
          >
            <PresetOrCustom
              testid="discord-away-minutes"
              value={settings.discordAwayMinutes ?? 0}
              presets={[{ value: 0, label: "Off" }, ...[5, 10, 15, 30, 60].map((m) => ({ value: m, label: `${m} min` }))]}
              min={1}
              max={1440}
              step={1}
              unit="min"
              emptyValue={0}
              defaultValue={10}
              onChange={(v) => onChange({ discordAwayMinutes: v })}
              aria-label="Minutes without input before you count as away"
              className="rounded-md border border-line bg-surface-2 px-2 py-1 text-ink"
              fieldClassName="w-16 rounded-md border border-line bg-surface-2 px-1.5 py-1 text-right text-ink"
            />
          </Row>
          <div className={away ? "" : "opacity-50"} aria-disabled={!away} data-testid="discord-away-rows" {...(away ? {} : { inert: true })}>
            <Row {...d("discordAwayMode")} label="While I am away, my profile shows" hint="Nothing: the game card is taken down until you are back. Away: the card stays, with “Away” under the game's name, as Discord shows an idle friend. A game's own choice (Your games, click its name) wins over this.">
              <Choice
                options={[
                  { value: "hide", label: "Nothing", title: "The card is cleared" },
                  { value: "away", label: "“Away” under the game", title: "The second line says Away" },
                ]}
                value={settings.discordAwayMode === "away" ? "away" : "hide"}
                onPick={(v) => onChange({ discordAwayMode: v })}
              />
            </Row>
          </div>
          <Row
            {...d("discordHideToastsStreaming")}
            label="Hold Lastshot's pop-ups while I stream or share my screen"
            hint="Lastshot's toasts (clip saved, replay paused) wait until the stream or the share ends, so viewers never see them. They are not lost: they show then."
          >
            <Toggle on={settings.discordHideToastsStreaming !== false} onClick={() => onChange({ discordHideToastsStreaming: settings.discordHideToastsStreaming === false })} label="Hold Lastshot's pop-ups while I stream or share my screen" />
          </Row>
        </>
      </div>
    </Section>
  );
}
