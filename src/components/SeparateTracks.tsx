import { useEffect, useState } from "react";
import { lastshot } from "../lib/bridge";
import type { TrackPreview } from "../lib/types";

/** What each track is called when nothing names it yet (the engine's words). */
export const TRACK_ROLES = ["Game", "Voice chat", "Other apps", "Mic"];

/**
 * The tracks a clip saved now would have, under "Separate tracks in clips":
 * track 1 is always the mix; then each kind of sound heard lately, named by
 * the app heard on it ("Valorant", "Discord"). Read every 2 s while shown.
 */
export default function SeparateTracks({ on, running }: { on: boolean; running: boolean }) {
  const [now, setNow] = useState<TrackPreview | null>(null);
  useEffect(() => {
    if (!on || !running) {
      setNow(null);
      return;
    }
    let live = true;
    const read = () =>
      void lastshot
        .recordTracksNow()
        .then((p) => live && setNow(p))
        .catch(() => undefined);
    read();
    const t = window.setInterval(read, 2000);
    return () => {
      live = false;
      window.clearInterval(t);
    };
  }, [on, running]);

  if (!on) {
    return <p className="text-[11px] text-ink-3" data-testid="tracks-preview">Clips have one sound track: the mix.</p>;
  }
  const heard = now?.names.slice(1) ?? [];
  const chip = (n: number, name: string, dim = false) => (
    <span key={`${n}-${name}`} className={`inline-flex items-center gap-1 rounded border border-line px-1.5 py-0.5 text-[11px] ${dim ? "text-ink-3" : "text-ink-2"}`}>
      <span className="tabular-nums text-ink-3">{n}</span>
      {name}
    </span>
  );
  return (
    <div className="flex flex-col gap-1.5" data-testid="tracks-preview">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-[11px] text-ink-3">{heard.length >= 2 ? "A clip saved now:" : "Tracks:"}</span>
        {chip(1, "Mix")}
        {heard.length >= 2 ? heard.map((name, i) => chip(i + 2, name)) : TRACK_ROLES.map((name, i) => chip(i + 2, name, true))}
      </div>
      <p className="text-[11px] text-ink-3">
        {heard.length >= 2
          ? "Each track is named after what was heard on it."
          : heard.length === 1
            ? `Only ${heard[0]} is heard now, so a clip saved now has just the mix. Tracks come with a second kind of sound.`
            : "Each kind of sound heard in the clip gets its track, named after the app (Valorant, Discord). A track nothing was heard on is left out."}
      </p>
    </div>
  );
}
