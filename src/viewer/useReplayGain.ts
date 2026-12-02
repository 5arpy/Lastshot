/** The ReplayGain level of the file on show, read once from its tags (replayGain.ts), 0 when off or untagged. */
import { useEffect, useState } from "react";
import { assetUrl } from "../lib/bridge";
import { gainFor, parseGainTags, readHead, type GainTags } from "./replayGain";

const cache = new Map<string, GainTags>();

export function useReplayGain(path: string, mode: "off" | "track" | "album", preamp: number, on: boolean): { db: number; tagged: boolean | null } {
  const [tags, setTags] = useState<GainTags | null>(null);
  useEffect(() => {
    setTags(null);
    if (!on || mode === "off") return;
    const hit = cache.get(path);
    if (hit) return setTags(hit);
    let alive = true;
    const ext = /\.([a-z0-9]+)$/i.exec(path)?.[1] ?? "";
    readHead(assetUrl(path))
      .then((b) => {
        const t = parseGainTags(b, ext);
        cache.set(path, t);
        if (cache.size > 400) cache.delete(cache.keys().next().value as string);
        if (alive) setTags(t);
      })
      .catch(() => alive && setTags({}));
    return () => {
      alive = false;
    };
  }, [path, mode, on]);
  if (!on || mode === "off") return { db: 0, tagged: null };
  if (!tags) return { db: 0, tagged: null };
  const has = tags.track !== undefined || tags.album !== undefined;
  return { db: gainFor(tags, mode, preamp), tagged: has };
}
