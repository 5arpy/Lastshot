/**
 * What Shift, Ctrl and Alt do in the snip overlay right now (NOTES "Capture finish": hints while a
 * modifier is held). One meaning for Alt: it turns a drag into the other kind of drag. While you size
 * something (a new box, the area's handles, an object's handle) it sizes from the centre; a drag that
 * sizes nothing pans the picture (and, when the picture isn't zoomed and has nothing to pan, moves the area).
 */
export type ModCtx = {
  /** "pick": no area yet; "rec": area picked for a recording; "mark": marking up a screenshot. */
  phase: "pick" | "rec" | "mark";
  /** A pick tool other than the plain area (text, colour, ruler, scroll). */
  pick?: "area" | "text" | "colour" | "ruler" | "scroll" | "free" | "live";
  /** The viewer is zoomed. */
  zoomed?: boolean;
};
export type ModsHeld = { shift: boolean; ctrl: boolean; alt: boolean };

/** The gesture lines for the keys held, in the order Shift, Ctrl, Alt. Empty when nothing is held or nothing applies. */
export function modGestures(c: ModCtx, h: ModsHeld): string[] {
  const out: string[] = [];
  const pickArea = c.phase !== "mark" && (!c.pick || c.pick === "area");
  if (h.shift) {
    if (h.ctrl) {
      if (pickArea || c.phase === "rec") out.push("Ctrl+Shift+drag: a 4:3 box");
    } else if (c.pick === "ruler") out.push("Shift+drag: a straight line");
    else if (pickArea) out.push("Shift+drag: a square box");
    else if (c.phase === "rec") out.push("Shift+drag a handle: keep the shape");
    else if (c.phase === "mark") out.push("Shift: square or straight line · keep the shape · add to the selection");
  }
  if (h.ctrl && !h.shift) {
    if (pickArea) out.push("Ctrl+drag: a 16:9 box");
    else if (c.phase === "mark") out.push("Ctrl+drag: zoom · click adds to the selection · moving without snapping");
  }
  if (h.alt) {
    if (pickArea) out.push("Alt+drag: from the centre");
    else if (c.phase === "rec") out.push("Alt+drag a handle: from the centre");
    else if (c.phase === "mark") out.push(c.zoomed ? "Alt+drag: pan · on a handle: from the centre" : "Alt+drag: move the area · on a handle: from the centre");
  }
  return out;
}

/** Which of `keys` (combo strings such as "Ctrl+C") start with exactly the held modifiers; the part after the modifiers. */
export function comboRest(combo: string, h: ModsHeld): string | null {
  const parts = combo.split("+");
  if (parts.length < 2) return h.shift || h.ctrl || h.alt ? null : combo;
  const key = parts[parts.length - 1];
  const mods = new Set(parts.slice(0, -1));
  const want = new Set([h.ctrl && "Ctrl", h.shift && "Shift", h.alt && "Alt"].filter(Boolean) as string[]);
  if (mods.size !== want.size) return null;
  for (const m of want) if (!mods.has(m)) return null;
  return key;
}

/** What the next open of the layer should do first (set by the live hub before it expands; read once). */
export const openIntent: { last: boolean } = { last: false };
