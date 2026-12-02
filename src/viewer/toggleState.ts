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

/** What is heard: muted, or the level at 0. The mute button, its tooltip and aria-pressed read this. */
export function isSilent(vol: { muted: boolean; v: number }): boolean {
  return vol.muted || vol.v === 0;
}

/** Mute flips; from silence the sound comes back (a level of 0 returns at 100 %, since flipping the flag alone would change nothing you hear). */
export function muteToggled(vol: { muted: boolean; v: number }): { muted: boolean; v: number } {
  return isSilent(vol) ? { v: vol.v === 0 ? 1 : vol.v, muted: false } : { ...vol, muted: true };
}
