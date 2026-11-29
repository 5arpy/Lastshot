/** The clip viewer's keys (rebindable in Settings, listed in the cheat sheet). */
import { declareShortcuts } from "../lib/shortcuts";

export const CLIPVIEW_SCOPE = "clipview";

export const CLIPVIEW_KEYS: { id: string; keys: string; label: string; group: string }[] = [
  { id: "back-5", keys: "Left", label: "Back 5 s (a picture: the previous one)", group: "Watch" },
  { id: "on-5", keys: "Right", label: "On 5 s (a picture: the next one)", group: "Watch" },
  { id: "back-1", keys: "Shift+Left", label: "Back 1 s", group: "Watch" },
  { id: "on-1", keys: "Shift+Right", label: "On 1 s", group: "Watch" },
  { id: "start", keys: "Home", label: "To the start", group: "Watch" },
  { id: "end", keys: "End", label: "To the end", group: "Watch" },
  { id: "vol-up", keys: "Up", label: "Louder", group: "Watch" },
  { id: "vol-down", keys: "Down", label: "Quieter", group: "Watch" },
  { id: "mute", keys: "M", label: "Mute / unmute", group: "Watch" },
  { id: "fullscreen", keys: "F", label: "Full screen (also double-click)", group: "Watch" },
  { id: "clean", keys: "H", label: "Clean view: hide the bars (they come back on mouse move)", group: "Watch" },
  { id: "exit", keys: "Escape", label: "Leave full screen / clean view / back to Files", group: "Watch" },
  { id: "prev", keys: "PageUp", label: "Previous clip", group: "Clips" },
  { id: "next", keys: "PageDown", label: "Next clip", group: "Clips" },
  { id: "star", keys: "S", label: "Star / unstar", group: "Clips" },
  { id: "rename", keys: "F2", label: "Rename", group: "Clips" },
  { id: "delete", keys: "Delete", label: "Move to the Recycle Bin (then the next clip)", group: "Clips" },
  { id: "delete-permanent", keys: "Shift+Delete", label: "Delete permanently (asks first, skips the Recycle Bin)", group: "Clips" },
  { id: "in", keys: "I", label: "Cut: in here", group: "Cut" },
  { id: "out", keys: "O", label: "Cut: out here", group: "Cut" },
  { id: "clear-cut", keys: "Ctrl+Shift+X", label: "Cut: clear in and out", group: "Cut" },
  { id: "copy", keys: "Ctrl+C", label: "Copy the clip (or the in–out part), ready to paste", group: "Share" },
  { id: "copy-frame", keys: "Ctrl+Shift+C", label: "Copy this frame as a picture", group: "Share" },
  { id: "save-part", keys: "Ctrl+S", label: "Save the in–out part as a new clip", group: "Share" },
  { id: "share", keys: "Ctrl+D", label: "Copy for Discord (under the size limit)", group: "Share" },
  { id: "to-editor", keys: "Ctrl+E", label: "Send to the editor's media bin", group: "Share" },
  { id: "open-editor", keys: "Ctrl+Shift+E", label: "Open in the editor as a new project", group: "Share" },
  { id: "playlist", keys: "P", label: "Playlist panel", group: "Playlist" },
  { id: "shuffle", keys: "X", label: "Shuffle on / off", group: "Playlist" },
  { id: "repeat", keys: "Shift+X", label: "Repeat: off, this one, the whole list", group: "Playlist" },
  { id: "slideshow", keys: "Shift+P", label: "Slideshow: pictures advance by themselves", group: "Playlist" },
  { id: "scrub-mode", keys: "Q", label: "Scrub mode: drag on the picture to sweep through the clip (Shift+drag: frame by frame)", group: "Watch" },
  { id: "goto", keys: "Ctrl+G", label: "Go to a time (type 1:23, 90 or +10)", group: "Watch" },
  { id: "subs", keys: "V", label: "Subtitles on / off (picks a file when there is none)", group: "Subtitles" },
  { id: "sub-earlier", keys: "Ctrl+,", label: "Subtitles earlier by 0.1 s", group: "Subtitles" },
  { id: "sub-later", keys: "Ctrl+.", label: "Subtitles later by 0.1 s", group: "Subtitles" },
  { id: "on-top", keys: "T", label: "Keep this window on top", group: "Window" },
  { id: "open", keys: "Ctrl+Alt+O", label: "Open a file in this tab (Ctrl+O opens one in a new tab)", group: "Open" },
  { id: "open-folder", keys: "Ctrl+Shift+O", label: "Open a folder (and the folders inside it) as the list", group: "Open" },
  { id: "add-files", keys: "Ctrl+Alt+A", label: "Add files to the end of the list", group: "Open" },
  { id: "tools", keys: "Y", label: "View tools: zoom, turn, mirror, grid, colour, crop, compare", group: "Watch" },
  { id: "prepare-frames", keys: "U", label: "Prepare frames: smooth frame by frame (the in–out part, the A–B loop or the whole clip; again: stop or free)", group: "Watch" },
  { id: "speed-reset", keys: "Backspace", label: "Back to normal speed", group: "Watch" },
  { id: "sub-prev", keys: "Ctrl+Left", label: "Jump to the previous subtitle line", group: "Subtitles" },
  { id: "sub-next", keys: "Ctrl+Right", label: "Jump to the next subtitle line", group: "Subtitles" },
  { id: "loud-prev", keys: "Ctrl+Shift+Left", label: "Back to the previous loud moment (from the sound wave)", group: "Watch" },
  { id: "loud-next", keys: "Ctrl+Shift+Right", label: "On to the next loud moment (from the sound wave)", group: "Watch" },
];
declareShortcuts(CLIPVIEW_SCOPE, CLIPVIEW_KEYS);
export const ck = (id: string) => {
  const k = CLIPVIEW_KEYS.find((x) => x.id === id);
  if (!k) throw new Error(`no clip viewer key ${id}`);
  return k;
};
