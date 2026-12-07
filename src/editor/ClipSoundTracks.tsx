/**
 * The Inspector's sound tracks of a clip with several (a Lastshot clip's game, voice chat, other
 * apps and mic; an OBS recording's tracks): each on or off, alone (S) or at its own level, like
 * the viewer's Tracks list. Every part on is the clip's mix as recorded; anything else plays the
 * chosen tracks, in the preview (their copies beside the picture) and in the export (decoded and
 * mixed). Stored on the item (AudioFx.tracks), so Undo, copy attributes and Detach audio keep it.
 */
import { useEffect, useState } from "react";
import { lastshot } from "../lib/bridge";
import type { FileMediaInfo } from "../lib/types";
import { Slider } from "../components/ValueControl";
import { cn } from "../utils/cn";
import { freshState, heard, picksOfState, sayState, stateOfPicks, trackSet, type TrackSet, type TrackState } from "../viewer/soundTracks";
import type { TrackPick } from "./project";

/** Each file's tracks, read once per file. */
const infos = new Map<string, Promise<FileMediaInfo | null>>();
export function fileTracks(path: string): Promise<FileMediaInfo | null> {
  let p = infos.get(path);
  if (!p) {
    p = lastshot.fileMediaInfo(path).catch(() => null);
    infos.set(path, p);
  }
  return p;
}

/** The tracks of every file (null until all are read). */
export function useFilesTracks(paths: string[]): (FileMediaInfo | null)[] | null {
  const key = paths.join("|");
  const [got, setGot] = useState<{ key: string; infos: (FileMediaInfo | null)[] } | null>(null);
  useEffect(() => {
    if (!key) return;
    let live = true;
    void Promise.all(key.split("|").map(fileTracks)).then((infos) => live && setGot({ key, infos }));
    return () => {
      live = false;
    };
  }, [key]);
  return got && got.key === key ? got.infos : null;
}

const layout = (s: TrackSet) => JSON.stringify([s.mixFirst, s.rows.map((r) => [r.n, r.name, r.pick])]);

/**
 * `paths`: the files of the selected clips. Several clips show their tracks when their files have
 * the same tracks (a session's clips: mute Discord in all of them at once).
 */
export default function ClipSoundTracks({ paths, tracks, onChange }: { paths: string[]; tracks: TrackPick[] | undefined; onChange: (t: TrackPick[] | undefined, commit: boolean, label: string) => void }) {
  const infos = useFilesTracks([...new Set(paths)]);
  const sets = (infos ?? []).map(trackSet);
  const set = sets[0] ?? trackSet(null);
  if (!set.rows.length || sets.some((s) => layout(s) !== layout(set))) return null;
  const st = stateOfPicks(set, tracks);
  const put = (next: TrackState, commit: boolean, label: string) => onChange(picksOfState(set, next), commit, label);
  const changed = !!tracks;
  const heardRows = set.rows.map((_, i) => heard(st, i));
  const alone = (i: number) => heardRows[i] && heardRows.filter(Boolean).length === 1;
  return (
    <div className="rounded-md border border-line bg-surface-2/60 p-1.5" data-testid="editor-sound-tracks" data-tracks={tracks ? tracks.map((t) => `${t.n}:${t.vol}`).join(",") : "own"}>
      <div className="mb-1 flex items-center gap-2 text-[11px]">
        <span className="text-ink-3">{set.mixFirst ? "Tracks of this clip" : "Sound tracks"}</span>
        <span className="min-w-0 flex-1 truncate text-right text-[10.5px] text-ink-4" data-testid="editor-tracks-now">
          {sayState(set, st).replace(/^Sound: /, "")}
        </span>
        {changed && (
          <button type="button" className="rounded px-1.5 py-0.5 text-[10.5px] text-ink-3 hover:bg-surface-3 hover:text-ink" onClick={() => put(freshState(set), true, "Sound tracks")} title={set.mixFirst ? "Every track on: the mix as recorded" : "Back to how the file plays"}>
            {set.mixFirst ? "All on" : "Reset"}
          </button>
        )}
      </div>
      {set.rows.map((r, i) => {
        const on = heardRows[i];
        const can = r.pick !== null;
        return (
          <div key={`${r.n}-${r.name}`} className={cn("mb-0.5 flex items-center gap-1.5 rounded px-1 py-0.5", on ? "bg-surface-3/60" : "")} data-testid="editor-track-row" data-on={on ? "1" : "0"}>
            <button
              type="button"
              role="switch"
              disabled={!can}
              aria-checked={on}
              aria-label={`${r.name}: ${on ? "on" : "off"}`}
              title={can ? `${on ? "Mute" : "Unmute"} ${r.name} in this clip` : `${r.detail}: cannot be played on its own here yet`}
              onClick={() => put({ ...st, on: st.on.map((v, k) => (k === i ? !on : v)), vol: st.vol.map((v, k) => (k === i && !on && v === 0 ? 1 : v)) }, true, on ? `Mute ${r.name}` : `Unmute ${r.name}`)}
              className={cn("grid h-6 w-6 shrink-0 place-items-center rounded hover:bg-surface-3 disabled:opacity-40", on ? "text-ink" : "text-ink-4")}
              data-testid="editor-track-on"
            >
              <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.4">
                <path d="M2.5 6h2.5L8.5 3v10L5 10H2.5z" className="fill-current" />
                {on ? <path d="M11 5.5c1 1.4 1 3.6 0 5M12.8 4c1.8 2.3 1.8 5.7 0 8" /> : <path d="M11 6l3.5 4M14.5 6L11 10" />}
              </svg>
            </button>
            <span className="w-4 shrink-0 text-right font-mono text-[10.5px] tabular-nums text-ink-4" title={`Track ${r.n} of the file`}>
              {r.n}
            </span>
            <span className={cn("line-clamp-2 min-w-0 flex-1 break-words text-[11px] leading-[13px]", on ? "text-ink" : "text-ink-4 line-through")} title={r.detail}>
              {r.name}
            </span>
            {can && (
              <Slider
                readout="side"
                min={0}
                max={200}
                step={5}
                unit="%"
                hotAbove={100}
                hostUndo
                value={Math.round(st.vol[i] * 100)}
                defaultValue={100}
                loudness="percent"
                title={`${r.name}'s level in this clip: ${Math.round(st.vol[i] * 100)}%. Drag (Shift: fine), double-click: 100%, right-click: type`}
                aria-label={`${r.name} level`}
                onChange={(v) => put({ ...st, on: st.on.map((x, k) => (k === i ? true : x)), vol: st.vol.map((x, k) => (k === i ? v / 100 : x)) }, false, `${r.name} level`)}
                onCommit={(v) => put({ ...st, on: st.on.map((x, k) => (k === i ? true : x)), vol: st.vol.map((x, k) => (k === i ? v / 100 : x)) }, true, `${r.name} level`)}
                className="w-[104px] shrink-0"
              />
            )}
            <button
              type="button"
              disabled={!can}
              aria-pressed={alone(i)}
              title={alone(i) ? "Every track again" : `Only ${r.name} in this clip`}
              onClick={() => put(alone(i) ? freshState(set) : { ...st, on: set.rows.map((_, k) => k === i), vol: st.vol.map((x, k) => (k === i && x === 0 ? 1 : x)) }, true, alone(i) ? "Every track" : `Only ${r.name}`)}
              className={cn("h-5 shrink-0 rounded px-1.5 text-[10.5px] font-semibold disabled:opacity-40", alone(i) ? "border border-amber-400 bg-amber-400 text-black" : "border border-line bg-surface-2 text-ink-3 hover:text-ink")}
              data-testid="editor-track-solo"
            >
              S
            </button>
          </div>
        );
      })}
      <p className="mt-1 text-[10.5px] leading-snug text-ink-4">
        {set.mixFirst ? "All on is the mix as recorded. Mute one (your Discord, a song) and the preview and export leave it out." : "The tracks that are on play together, in the preview and the export."}
      </p>
    </div>
  );
}
