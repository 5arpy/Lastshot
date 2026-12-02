import { useEffect, useState } from "react";
import { lastshot } from "../lib/bridge";
import type { AppSettings, DiscordStatus } from "../lib/types";
import { Row, Section, Toggle } from "./ui";

/** The settings the Discord section owns ("Reset this section" puts these back). */
export const DISCORD_KEYS = ["discordPresence", "discordShowGame", "discordShowButton", "discordShowIdle"];

/** What friends see on your Discord profile right now, and whether Discord is there. */
function Preview({ on }: { on: boolean }) {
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
  if (!on) return <>Off: nothing is shown on your profile.</>;
  if (!s) return <>Checking…</>;
  const shown = s.details ? (s.state ? `${s.details} · ${s.state}` : s.details) : "";
  return (
    <span data-testid="discord-preview">
      {shown ? <>Friends see: <span className="text-ink">Lastshot, {shown}</span>.</> : <>Nothing to show right now.</>}{" "}
      {s.connected ? "Discord is connected." : "Discord is not running; it shows up as soon as you start it."}
    </span>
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
  return (
    <Section
      id="discord"
      category="app"
      resetKeys={DISCORD_KEYS}
      title="Discord status"
      description="Shows what you are doing in Lastshot on your Discord profile: “Clipping Roblox”, “Recording”, with how long. Also called Rich Presence or activity status."
    >
      <Row
        {...d("discordPresence")}
        label="Show Lastshot on my Discord profile"
        hint={
          <>
            <Preview on={on} />
            <br />
            Only the Discord app on this PC is told; nothing is sent over the internet by Lastshot. Discord&apos;s own switch (User Settings › Activity Privacy) still applies.
          </>
        }
      >
        <Toggle on={on} onClick={() => onChange({ discordPresence: !on })} label="Show Lastshot on my Discord profile" />
      </Row>
      {on && (
        <>
          <Row {...d("discordShowGame")} label="Show the game name" hint="“Clipping Roblox”. Off: just “Instant replay on”. Only a game's name is ever shown, never a window title, a tab or a chat.">
            <Toggle on={settings.discordShowGame !== false} onClick={() => onChange({ discordShowGame: settings.discordShowGame === false })} label="Show the game name" />
          </Row>
          <Row {...d("discordShowButton")} label="Show a “Get Lastshot” button" hint="A button on your status that opens the Lastshot download page. Discord does not show it to you, only to others.">
            <Toggle on={settings.discordShowButton !== false} onClick={() => onChange({ discordShowButton: settings.discordShowButton === false })} label="Show a Get Lastshot button" />
          </Row>
          <Row {...d("discordShowIdle")} label="Show a status when idle" hint="Off: your profile shows Lastshot only while the instant replay is on or you are recording.">
            <Toggle on={!!settings.discordShowIdle} onClick={() => onChange({ discordShowIdle: !settings.discordShowIdle })} label="Show a status when idle" />
          </Row>
        </>
      )}
    </Section>
  );
}
