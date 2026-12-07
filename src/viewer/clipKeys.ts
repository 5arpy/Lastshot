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
  { id: "note-at", keys: "N", label: "Note at this moment (adds a time-stamped line to this clip's note)", group: "Watch" },
  { id: "fullscreen", keys: "F", label: "Full screen (also double-click)", group: "Watch" },
  { id: "clean", keys: "Shift+F", label: "Clean view: the bars float and hide when the mouse rests (they come back on a move, or at the top or bottom edge)", group: "Watch" },
  { id: "zen", keys: "Ctrl+H", label: "Hide everything: bars, pointer and panels, so nothing covers the picture (again, or Esc, brings them back)", group: "Watch" },
  { id: "exit", keys: "Escape", label: "Leave full screen / clean view / back to Files", group: "Watch" },
  { id: "prev", keys: "PageUp", label: "Previous clip", group: "Clips" },
  { id: "next", keys: "PageDown", label: "Next clip", group: "Clips" },
  { id: "star", keys: "S", label: "Star / unstar", group: "Clips" },
  { id: "rename", keys: "F2", label: "Rename", group: "Clips" },
  { id: "delete", keys: "Delete", label: "Delete (to the Recycle Bin, then the next clip)", group: "Clips" },
  { id: "delete-permanent", keys: "Shift+Delete", label: "Delete permanently (asks first, skips the Recycle Bin)", group: "Clips" },
  { id: "quick-edit", keys: "E", label: "Quick edit: the bar becomes a cutting bar (split, remove parts, drag the ends), with crop, turn, speed, save, overwrite and copy for Discord", group: "Cut" },
  { id: "in", keys: "I", label: "The clip starts here (opens quick edit)", group: "Cut" },
  { id: "out", keys: "O", label: "The clip ends here (opens quick edit)", group: "Cut" },
  { id: "clear-cut", keys: "Ctrl+Shift+X", label: "Keep the whole clip (clear the cut)", group: "Cut" },
  { id: "copy", keys: "Ctrl+C", label: "Copy the clip (or the in–out part), ready to paste", group: "Share" },
  { id: "copy-frame", keys: "Ctrl+Shift+C", label: "Copy this frame as a picture", group: "Share" },
  { id: "save-part", keys: "Ctrl+S", label: "Trim: save the cut as a new clip", group: "Share" },
  { id: "share", keys: "Ctrl+D", label: "Copy for Discord (under the size limit)", group: "Share" },
  { id: "to-editor", keys: "Ctrl+E", label: "Add to the edit: send it to the editor's media bin", group: "Share" },
  { id: "open-editor", keys: "Ctrl+Shift+E", label: "Open in editor as a new project", group: "Share" },
  { id: "markup", keys: "Ctrl+M", label: "Mark up: arrows, text, blur, steps, crop (a video: this frame); saves a copy", group: "Share" },
  { id: "playlist", keys: "P", label: "Playlist panel", group: "Playlist" },
  { id: "shuffle", keys: "X", label: "Shuffle on / off", group: "Playlist" },
  { id: "repeat", keys: "Shift+X", label: "Repeat: off, the whole list, this one", group: "Playlist" },
  { id: "slideshow", keys: "Shift+S", label: "Slideshow: pictures advance by themselves", group: "Playlist" },
  { id: "list-first", keys: "Shift+Home", label: "Play the first item of the list", group: "Playlist" },
  { id: "list-last", keys: "Shift+End", label: "Play the last item of the list", group: "Playlist" },
  { id: "list-position", keys: "Shift+P", label: "Say where you are in the list: 2 of 5, the name, what is next", group: "Playlist" },
  { id: "scrub-mode", keys: "Q", label: "Scrub mode: drag on the picture to sweep through the clip (Shift+drag: frame by frame)", group: "Watch" },
  { id: "goto", keys: "Ctrl+G", label: "Go to a time (type 1:23, 90 or +10)", group: "Watch" },
  { id: "subs", keys: "V", label: "Subtitles on / off (picks a file when there is none)", group: "Subtitles" },
  { id: "sub-style", keys: "Shift+V", label: "Subtitle style: font, colour, edge, background, place (drag the text to move it)", group: "Subtitles" },
  { id: "sub-earlier", keys: "Ctrl+,", label: "Subtitles earlier by 0.1 s", group: "Subtitles" },
  { id: "sub-later", keys: "Ctrl+.", label: "Subtitles later by 0.1 s", group: "Subtitles" },
  { id: "on-top", keys: "T", label: "Keep this window on top", group: "Window" },
  { id: "open", keys: "Ctrl+Alt+O", label: "Open a file in this tab (Ctrl+O opens one in a new tab)", group: "Open" },
  { id: "open-folder", keys: "Ctrl+Shift+O", label: "Open a folder (and the folders inside it) as the list", group: "Open" },
  { id: "add-files", keys: "Ctrl+Alt+A", label: "Add files to the end of the list", group: "Open" },
  { id: "tools", keys: "Y", label: "View tools: zoom, turn, mirror, grid, colour, crop, compare", group: "Watch" },
  { id: "prepare-frames", keys: "U", label: "Pre-render: decode ahead so frame steps and scrubbing are instant (the in–out part, the A–B loop, or as much of the clip as the memory holds; again: pause, carry on or free)", group: "Watch" },
  { id: "speed-reset", keys: "Backspace", label: "Back to normal speed", group: "Watch" },
  { id: "sub-prev", keys: "Ctrl+Left", label: "Jump to the previous subtitle line", group: "Subtitles" },
  { id: "sub-next", keys: "Ctrl+Right", label: "Jump to the next subtitle line", group: "Subtitles" },
  { id: "media-panel", keys: "Ctrl+I", label: "Media panel: sound effects (boost, normalise, night mode, delay), picture, sound tracks, chapters, file info", group: "Watch" },
  { id: "speed-up-fine", keys: "Ctrl+Shift+Up", label: "Speed up by 0.05× (J and L step through the list)", group: "Watch" },
  { id: "speed-down-fine", keys: "Ctrl+Shift+Down", label: "Slow down by 0.05×", group: "Watch" },
  { id: "chapter-prev", keys: "Alt+PageUp", label: "Previous chapter", group: "Watch" },
  { id: "chapter-next", keys: "Alt+PageDown", label: "Next chapter", group: "Watch" },
  { id: "audio-track", keys: "Alt+A", label: "Next sound track (files with several)", group: "Watch" },
  { id: "aspect", keys: "Shift+E", label: "Shape: the file's own, 16:9, 4:3, 21:9, 1:1, 9:16…", group: "Watch" },
  { id: "audio-only", keys: "Alt+V", label: "Audio only: a video plays as sound, with its wave or a visualizer instead of the picture (again: the picture is back)", group: "Watch" },
  { id: "visualizer", keys: "Alt+W", label: "Visualizer for sound: off, bars, waveform line, circle", group: "Watch" },
  { id: "mark-prev", keys: "[", label: "Back to the previous mark (the moments you marked while playing or recording)", group: "Watch" },
  { id: "mark-next", keys: "]", label: "On to the next mark", group: "Watch" },
  { id: "loud-prev", keys: "Ctrl+Shift+Left", label: "Back to the previous loud moment (from the sound wave)", group: "Watch" },
  { id: "loud-next", keys: "Ctrl+Shift+Right", label: "On to the next loud moment (from the sound wave)", group: "Watch" },
];
declareShortcuts(CLIPVIEW_SCOPE, CLIPVIEW_KEYS);
export const ck = (id: string) => {
  const k = CLIPVIEW_KEYS.find((x) => x.id === id);
  if (!k) throw new Error(`no clip viewer key ${id}`);
  return k;
};

/** The plain keys the viewer answers (its declared single keys, plus J K L , . which it reads itself): a list beside it never takes them as type-to-find. */
export const VIEWER_PLAIN_KEYS = new RegExp(
  "^(?:" + [...CLIPVIEW_KEYS.map((k) => k.keys).filter((k) => k.length === 1), "j", "k", "l", ",", "."].map((k) => k.replace(/[[\]\\^$.*+?()|{}]/g, "\\$&")).join("|") + ")$",
  "i",
);
