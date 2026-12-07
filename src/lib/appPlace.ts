import type { AppView } from "./devices";

/**
 * Where an app row says it plays, and the one line that explains any difference. Pure: the same state is always the same
 * words, so a line can never blink or loop (the 2026-12-06 yellow flash). The box is the ROUTE (Windows' own per-app
 * setting, else the rule just set), never the output of whichever session happened to be open: the old box said VB3
 * after a move to VB1 until Discord played a sound.
 */
export interface Place {
  /** Endpoint id for the "Plays on" box (null = Windows default). */
  value: string | null;
  /** Outputs the app itself picks (its own setting), apart from the route. */
  own: string[];
  /** The sound is still on these outputs, not the route: the app moves at its next sound. */
  lagging: string[];
  /** Windows' setting differs from the rule: the rule's id. */
  ruleDiffers: string | null;
  /** Why the box says it (grey words beside it). */
  why: PlaceWhy;
  /** The route the app ignores while it plays elsewhere (Windows' setting or the rule), said once plainly. */
  routeIgnored: string | null;
}

/** Moves made from Lastshot in the last few seconds: the sound may still sit on the old output until the app's next sound. */
const movedAt = new Map<string, number>();
export const MOVE_GRACE_MS = 8000;
export function noteMove(exe: string, now = Date.now()): void {
  movedAt.set(exe.toLowerCase(), now);
}
export function justMoved(exe: string, now = Date.now()): boolean {
  const t = movedAt.get(exe.toLowerCase());
  return t !== undefined && now - t < MOVE_GRACE_MS;
}

/** Why the box says what it says, shown beside it in a few grey words. */
export type PlaceWhy = "default" | "windows" | "rule" | "app" | "moving";
export const WHY_WORDS: Record<PlaceWhy, string> = {
  default: "follows Windows' default",
  windows: "set in Windows",
  rule: "your rule",
  app: "chosen inside the app",
  moving: "moves at its next sound",
};

/**
 * One truth (2026-12-06, "says everything is on vb1 but some are on vb3"): an app that plays right now is shown where its
 * sound really is. Windows' per-app setting or a rule wins only when the sound is there too, when nothing plays (the route
 * is where the next sound goes), or for a few seconds after a move made here (the old session lingers until the next sound).
 */
export function appPlace(a: AppView, renderIds: string[], defId: string | undefined, failed: boolean, moved = false): Place {
  const on = (id: string) => renderIds.includes(id);
  const playing = (a.outputsNow?.length ? a.outputsNow : a.outputNow ? [a.outputNow] : []).filter(on);
  const rule = a.output?.id ?? null;
  const routed = a.routed ?? null;
  const route = failed ? null : routed ?? rule;
  const own = (a.ownPicks ?? []).filter(on);
  const onDefaultOnly = playing.length === 1 && playing[0] === defId;
  const real = playing.length > 0 && !(onDefaultOnly && !rule && !routed) ? playing[0] : null;
  // Sounding now, somewhere the route is not, and not just moved here: the sound is the truth.
  const soundWins = !!route && a.playing && playing.length > 0 && !playing.includes(route) && !moved;
  const value = soundWins ? (onDefaultOnly && !rule ? null : playing[0]) : route ?? real ?? null;
  const lagging = !soundWins && route && own.length === 0 && playing.length > 0 && !playing.includes(route) ? playing : [];
  const ruleDiffers = rule && routed && routed !== rule && !failed ? rule : null;
  const why: PlaceWhy =
    lagging.length > 0 ? "moving"
    : value === null ? "default"
    : value !== route ? "app"
    : routed && routed === value && !(rule === value) ? "windows"
    : "rule";
  return { value, own: soundWins ? own.filter((o) => o !== playing[0]) : own, lagging, ruleDiffers, why, routeIgnored: soundWins ? route : null };
}

/** The first words of a device name: "VB3 (VB-Audio Voicemeeter VAIO)" -> "VB3". */
export const shortDev = (name: string): string => name.split(" (")[0].trim() || name;

/** What an app that picks its own device must be told: where to change it. Plain words, one per kind of app. */
export function ownPickHelp(exe: string, pretty: string): { who: string; how: string } {
  const e = exe.toLowerCase();
  if (e.startsWith("discord")) return { who: "Discord's own setting", how: "In Discord: Settings › Voice & Video › Output Device. Pick Default (it follows Windows' calls device, set under Default devices) or the same device." };
  if (e.startsWith("obs")) return { who: "OBS's own setting", how: "In OBS: Settings › Audio › Advanced › Monitoring Device, or the source's Audio Monitoring." };
  if (/^(chrome|msedge|brave|firefox|opera|vivaldi)/.test(e)) return { who: `${pretty}, or a website in it,`, how: "A site can choose its own speakers (a call or a player's output menu). Set it back to default there." };
  return { who: `${pretty}'s own audio setting`, how: `Open ${pretty}'s sound settings and set its output device to Default, or to the same device.` };
}
