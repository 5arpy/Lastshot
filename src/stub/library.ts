/** Stub of the library: a simulated clip folder (generated names, nothing from the user's disk). */
import type { ClipMetadata } from "../lib/types";
import { DEFAULT_SETTINGS } from "../lib/bridge";
import { keep, on } from "./core";
import { VIDEO_SECONDS } from "./media";

export const CLIPS_ROOT = DEFAULT_SETTINGS.outputDir;
const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);
const DAY = 86_400_000;

// [file name, game folder, age in days, seconds, MB]
const SPEC: [string, string | null, number, number, number][] = [
  ["Clutch 1v3 on Mirage.mp4", "cs2", 0, 28, 84],
  ["Ace round 14.mp4", "cs2", 0.2, 41, 120],
  ["Last second flag grab.mp4", "valorant", 1, 19, 52],
  ["Recording 2026-12-02 21-14-08.mp4", null, 1.1, 1260, 1410],
  ["Replay 2026-12-01 18-02-44.mp4", null, 2, 30, 76],
  ["A very long clip name that keeps going on and on to see how the card, the list row and the tab title cut it off at the end.mp4", null, 3, 22, 61],
  ["クラッチ 最後の一発.mp4", "valorant", 4, 17, 44],
  ["Скоростной прыжок.mp4", null, 5, 12, 30],
  ["Funny bug in the lobby.mp4", null, 9, 9, 22],
  ["Boss fight attempt 7.mp4", "elden-ring", 12, 95, 210],
];

const thumb = (i: number): string => {
  const c = document.createElement("canvas");
  c.width = 160;
  c.height = 90;
  const g = c.getContext("2d")!;
  g.fillStyle = `hsl(${(i * 47) % 360} 55% 35%)`;
  g.fillRect(0, 0, 160, 90);
  g.fillStyle = "rgba(255,255,255,.8)";
  g.beginPath();
  g.arc(30 + ((i * 29) % 100), 45, 14, 0, 7);
  g.fill();
  return c.toDataURL("image/jpeg", 0.6);
};

export const CLIPS: ClipMetadata[] = SPEC.map(([name, game, age, sec, mb], i) => {
  const path = `${CLIPS_ROOT}\\${game ? game + "\\" : ""}${name}`;
  return {
    id: "stub-clip-" + i,
    path,
    file_name: name,
    title: name.replace(/\.mp4$/, ""),
    duration_seconds: sec,
    size_bytes: mb * 1_048_576,
    created_unix_ms: NOW - age * DAY,
    width: 1920,
    height: 1080,
    fps: 60,
    has_audio: true,
    game,
    thumbnail: null,
    favorite: i === 1,
    tags: i === 0 ? ["highlight"] : [],
  };
});

/** The library sequence number: live.ts sets it to count the changes made from outside. */
export const libSeq = { get: (): number => 1 };
const favs = keep<string[]>("favorites", () => CLIPS.filter((c) => c.favorite).map((c) => c.path));
const withState = (): ClipMetadata[] => CLIPS.map((c) => ({ ...c, favorite: favs.get().includes(c.path) }));

on({
  get_library: () => ({ seq: libSeq.get(), clips: withState() }),
  get_recorded_clips: () => withState(),
  library_dirs: () => [],
  library_watch_dirs: () => undefined,
  get_clip_thumbnail: ({ path }) => thumb(Math.max(0, CLIPS.findIndex((c) => c.path === path))),
  set_clip_favorite: ({ path, favorite }) => {
    favs.set([...favs.get().filter((p) => p !== path), ...(favorite ? [path] : [])]);
  },
  set_clips_favorite: ({ paths, favorite }) => {
    favs.set([...favs.get().filter((p) => !paths.includes(p)), ...(favorite ? paths : [])]);
  },
  // The clips given sound tracks below have sound (the editor shows their Audio section and tracks).
  media_info: ({ path }) => ({ kind: "video", duration: VIDEO_SECONDS, width: 640, height: 360, hasAudio: soundTracksOf(String(path ?? "")).length > 0 }),
  viewer_media_info: ({ path }) => ({ container: "webm", duration: VIDEO_SECONDS, tracks: [{ kind: "video", index: 0, codec: "vp8", language: "", name: "", default: true, width: 640, height: 360, fps: 30, channels: 0, sampleRate: 0, remuxIndex: null }, ...soundTracksOf(String(path ?? ""))], chapters: [], dir: false }),
  // The viewer plays a track alone from a temp copy; the preview plays the clip itself.
  sound_track_file: ({ path }) => path,
  take_viewer_queue: () => [],
  take_pending_open: () => null,
  media_base: () => null,
});

/**
 * Sound tracks of the preview's clips: "Last second flag grab" is a Lastshot clip with separate
 * tracks (the mix, Valorant, Discord, the mic); "Boss fight attempt 7" is an OBS-style recording
 * with three unnamed tracks; the rest have one.
 */
function soundTracksOf(path: string) {
  const aac = (index: number, name: string, def = false) => ({ kind: "audio", index, codec: "AAC", language: "", name, default: def, width: 0, height: 0, fps: 0, channels: 2, sampleRate: 48000, remuxIndex: index });
  if (/flag grab/i.test(path)) return [aac(0, "Mix", true), aac(1, "Valorant"), aac(2, "Discord"), aac(3, "Mic")];
  if (/boss fight/i.test(path)) return [aac(0, "", true), aac(1, ""), aac(2, "")];
  return [];
}

const clipOf = (path: string): ClipMetadata =>
  CLIPS.find((c) => c.path === path) ?? { ...CLIPS[0], id: "stub-file", path, file_name: path.split("\\").pop() || path, title: (path.split("\\").pop() || path).replace(/\.[^.]+$/, ""), game: null };

on({
  // A file is listed by its folder but not there when opened: "gone before" (a file removed while the list stood, card playlist F53) or "gone-file" (the viewer error card, T41).
  open_video_file: ({ path }) => {
    if (/gone before|gone-file/i.test(String(path))) throw new Error("The system cannot find the file specified. (os error 2)");
    return clipOf(path);
  },
  embedded_subtitles: () => [],
  media_facts: ({ paths }) =>
    paths.map((path: string) => {
      const c = CLIPS.find((x) => x.path === path);
      return { path, length: c ? c.duration_seconds : VIDEO_SECONDS, width: c ? c.width : 640, height: c ? c.height : 360, createdMs: c ? c.created_unix_ms : null };
    }),
});
