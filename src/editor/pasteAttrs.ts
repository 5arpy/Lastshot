import type { EdItem, EdTimeline, Picture } from "./project";
import { DEFAULT_FX } from "./project";
import { hasSpeed, setSpeed } from "./speed";

/**
 * Paste attributes (Premiere's dialog, kept short): the copied clip's
 * settings, by group, onto the selected clips. Crop and the dissolve are off
 * by default: they belong to one shot, not to a look.
 */
export type AttrGroup = "place" | "turn" | "crop" | "fades" | "dissolve" | "sound" | "speed";

export const ATTR_GROUPS: { id: AttrGroup; label: string; title: string }[] = [
  { id: "place", label: "Position and size", title: "Where it sits, its size, angle and fill" },
  { id: "turn", label: "Turn and flip", title: "Quarter turns and mirroring" },
  { id: "crop", label: "Crop", title: "The part of the picture kept (usually only right for the same shot)" },
  { id: "fades", label: "Fades", title: "Fade in and fade out" },
  { id: "dissolve", label: "Dissolve", title: "Dissolve from the clip before it" },
  { id: "sound", label: "Audio", title: "Volume, fades, EQ, normalise and the rest of the audio settings" },
  { id: "speed", label: "Speed", title: "Clip speed and freeze" },
];

export const DEFAULT_PICK: AttrGroup[] = ["place", "turn", "fades", "sound", "speed"];

const FIELDS: Record<"place" | "turn" | "crop" | "fades" | "dissolve", (keyof Picture)[]> = {
  place: ["scale", "scaleY", "cx", "cy", "angle", "fill", "lock"],
  turn: ["rot90", "flipH", "flipV"],
  crop: ["crop"],
  fades: ["fadeIn", "fadeOut"],
  dissolve: ["xfade"],
};

const KEY = "lastshot.editor.pasteAttrs";

export function loadPick(): AttrGroup[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "null") as unknown;
    if (Array.isArray(v)) return ATTR_GROUPS.map((g) => g.id).filter((id) => v.includes(id));
  } catch {
    /* no storage */
  }
  return DEFAULT_PICK;
}

export function savePick(pick: AttrGroup[]) {
  try {
    localStorage.setItem(KEY, JSON.stringify(pick));
  } catch {
    /* no storage */
  }
}

const isPic = (i: EdItem) => i.kind === "video" || i.kind === "image";
const hasSound = (i: EdItem) => i.kind === "audio" || (i.kind === "video" && !!i.hasAudio);

/** The copied clip's chosen settings onto `ids` (one timeline; the caller makes it one Undo step). */
export function pasteAttrs(tl: EdTimeline, ids: string[], src: EdItem, pick: AttrGroup[]): EdTimeline {
  const on = new Set(pick);
  const keys = (["place", "turn", "crop", "fades", "dissolve"] as const).filter((g) => on.has(g)).flatMap((g) => FIELDS[g]);
  const want = new Set(ids);
  let out: EdTimeline = {
    ...tl,
    items: tl.items.map((it) => {
      if (!want.has(it.id) || it.id === src.id) return it;
      let next = it;
      if (keys.length && isPic(it) && isPic(src)) {
        const pic: Picture = { ...it.pic };
        const from = src.pic ?? {};
        for (const k of keys) {
          if (from[k] === undefined) delete pic[k];
          else (pic as Record<string, unknown>)[k] = from[k];
        }
        next = { ...next, pic };
      }
      if (on.has("sound") && hasSound(it) && hasSound(src)) next = { ...next, audio: { ...DEFAULT_FX, ...src.audio, tracks: src.path === it.path ? src.audio?.tracks : it.audio?.tracks } };
      return next;
    }),
  };
  if (on.has("speed") && hasSpeed(src)) {
    const rate = src.rate ?? 1;
    const speedy = ids.filter((id) => {
      const it = out.items.find((i) => i.id === id);
      return it && it.id !== src.id && hasSpeed(it) && (it.rate ?? 1) !== rate;
    });
    if (speedy.length) out = setSpeed(out, speedy, rate);
  }
  return out;
}
