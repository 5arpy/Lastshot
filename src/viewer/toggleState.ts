/**
 * One rule for every lit button, menu tick, tooltip and aria-pressed: it shows what is on screen, never the wish flag.
 * The flags a person sets (`panel`, `mediaPanel`) stay true while a mode (full screen, Clean view, Ctrl+H) hides the panel;
 * these functions say what is really drawn, and ClipViewer's draw conditions and its buttons both read them.
 */

export type DockMode = { zen: boolean; clean: boolean; fullscreen: boolean; peekDocks: boolean };

/** Clean view and full screen give the picture the whole window (until a panel is asked for); Ctrl+H hides every panel. */
export function docksHidden(m: DockMode): boolean {
  return m.zen || ((m.clean || m.fullscreen) && !m.peekDocks);
}

/** The side panel (Folder / Playlist) is drawn only when it is wanted and no mode hides it. */
export function playlistShown(panel: boolean, hidden: boolean): boolean {
  return panel && !hidden;
}

/** The media panel: not for a picture, and hidden by the same modes. */
export function mediaShown(mediaPanel: boolean, hidden: boolean, isPicture: boolean): boolean {
  return mediaPanel && !hidden && !isPicture;
}

/**
 * What asking for a dock does (P / Ctrl+I, its button, its menu row, the panel's own close).
 * - The docks are hidden by a mode: the dock shows (Ctrl+H ends; Clean view / full screen peek until the mode ends).
 * - Hiding a dock a mode's peek shows: a dock that was on before the mode only steps aside for the rest of the mode,
 *   so leaving the mode brings it back lit (the person's own "on" survives a peek); one first opened in the mode closes.
 * - Otherwise it flips.
 */
export type DockAsk = { shown: boolean; hidden: boolean; zen: boolean; inMode: boolean; onBeforeMode: boolean };
export type DockStep = { endZen: boolean; peek: boolean; open: boolean | null; stepAside: boolean };
export function dockAsked(a: DockAsk): DockStep {
  if (a.hidden) return { endZen: a.zen, peek: a.inMode, open: true, stepAside: false };
  if (a.shown && a.inMode && a.onBeforeMode) return { endZen: false, peek: false, open: null, stepAside: true };
  return { endZen: false, peek: false, open: !a.shown, stepAside: false };
}

/** What is heard: muted, or the level at 0. The mute button, its tooltip and aria-pressed read this. */
export function isSilent(vol: { muted: boolean; v: number }): boolean {
  return vol.muted || vol.v === 0;
}

/** Mute flips; from silence the sound comes back (a level of 0 returns at 100 %, since flipping the flag alone would change nothing you hear). */
export function muteToggled(vol: { muted: boolean; v: number }): { muted: boolean; v: number } {
  return isSilent(vol) ? { v: vol.v === 0 ? 1 : vol.v, muted: false } : { ...vol, muted: true };
}
