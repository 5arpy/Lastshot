/**
 * How the app does the Share verbs, registered once by App and used by every
 * surface of the main window (clip cards, list rows, Home, the viewer's list)
 * through `useClipShare`. A surface never learns how a copy or a shrink runs.
 */
import { useMemo } from "react";
import type { ClipMetadata } from "./types";
import { isTauri } from "./bridge";
import { type SharePart, type ShareSubject, shareInput, shareOps } from "./shareOps";
import type { EditorIntent } from "../editor/inbox";
import type { ShareInput } from "./share";
import type { ShareOps } from "../components/ShareMenu";
import type { ClipHandlers } from "./clipActions";
import { openCompare } from "./compareUi";
import { partCuts } from "./parts";

export interface ShareHub {
  copy: (clip: ClipMetadata) => void;
  shrink: (clip: ClipMetadata, range: SharePart | undefined, limitMb: number) => void;
  edit: (path: string, intent: EditorIntent, range?: SharePart) => void;
  toast: (tone: "ok" | "info" | "err", title: string, body?: string) => void;
  settingsMb: () => number;
  /** Send the clip (or its part) to the Discord channel at `channel` in Settings; -1 opens Settings. */
  discord: (clip: ClipMetadata, range: SharePart | undefined, limitMb: number, channel: number) => void;
  /** The names of the Discord channels set up in Settings. */
  channels: () => string[];
  /** Saves the clip as separate clips cut at these moments (seconds). */
  parts: (clip: ClipMetadata, cuts: number[]) => void;
  /** Sends a file that is ready (an editor export) to the Discord channel at `channel`; -1 or a channel no longer there opens Settings and sends nothing. */
  sendFile: (path: string, channel: number, title: string) => void;
}

let impl: ShareHub | null = null;

/** The hub's identity never changes, so a card made before App registered still works once it does. */
const hub: ShareHub = {
  copy: (c) => impl?.copy(c),
  shrink: (c, r, mb) => impl?.shrink(c, r, mb),
  edit: (p, i, r) => impl?.edit(p, i, r),
  toast: (t, a, b) => impl?.toast(t, a, b),
  settingsMb: () => impl?.settingsMb() ?? 10,
  discord: (c, r, mb, ch) => impl?.discord(c, r, mb, ch),
  channels: () => impl?.channels() ?? [],
  parts: (c, cuts) => impl?.parts(c, cuts),
  sendFile: (p, ch, t) => impl?.sendFile(p, ch, t),
};

/** App sets how the verbs run (every render, with the latest handlers); null takes it away (on unmount). */
export function setShareImpl(h: ShareHub | null): void {
  impl = h;
}

/** Whether this window can run the verbs (the main window can; a window without App cannot). */
export const shareAvailable = () => impl !== null;

/** What a clip card knows about the clip, as the Share menu needs it. */
export function subjectOfClip(c: ClipMetadata): ShareSubject {
  return {
    path: c.path,
    title: c.title || c.file_name,
    game: c.game,
    createdMs: c.created_unix_ms,
    sizeBytes: c.size_bytes,
    seconds: c.duration_seconds,
    width: c.width,
    height: c.height,
    fps: c.fps,
    hasAudio: c.has_audio,
    video: /\.(mp4|m4v|mov|mkv|webm|avi)$/i.test(c.path),
  };
}

/** The input and ops of a library clip's Share button (null in a window that has no hub). */
export function useClipShare(clip: ClipMetadata | null | undefined): { input: (mb: number) => ShareInput; ops: ShareOps; settingsMb: number } | null {
  return useMemo(() => {
    if (!clip) return null;
    const s = subjectOfClip(clip);
    return {
      input: (mb: number) => shareInput(s, mb, null, isTauri(), hub.channels()),
      ops: shareOps(s, null, { copy: () => hub.copy(clip), shrink: (mb) => hub.shrink(clip, undefined, mb), discord: (mb, ch) => hub.discord(clip, undefined, mb, ch), edit: (i) => hub.edit(clip.path, i), toast: hub.toast, native: isTauri() }),
      settingsMb: hub.settingsMb(),
    };
  }, [clip]);
}

/** The size limit from Settings (the default of the Share menu's limit chips). */
export const shareSettingsMb = () => hub.settingsMb();
/** The names of the Discord channels set up in Settings. */
export const shareChannels = () => hub.channels();
/** Sends a clip (or its part) to the Discord channel at `channel` in Settings. */
export const shareToDiscord = (clip: ClipMetadata, range: SharePart | undefined, limitMb: number, channel: number) => hub.discord(clip, range, limitMb, channel);
/** Sends a file that is ready (an editor export) to the Discord channel at `channel`; -1 opens Settings. */
export const shareSendFile = (path: string, channel: number, title: string) => hub.sendFile(path, channel, title);

/**
 * The share and compare verbs of the clip registry (make-vertical, make-gif,
 * copy-caption, compare) for any surface: it hands in how to find the library
 * clip behind a path, and gets the handlers to merge into its own. A file that
 * is not in the library gets a plain sentence, never a silent nothing.
 */
export function shareVerbHandlers(find: (path: string) => ClipMetadata | undefined): ClipHandlers {
  const withClip = (path: string, run: (c: ClipMetadata, ops: ReturnType<typeof shareOps>) => void) => {
    const c = find(path);
    if (!c) return hub.toast("info", "Only for clips Lastshot saved", "Open the file in the editor to make a short or a GIF from it.");
    const s = subjectOfClip(c);
    run(c, shareOps(s, null, { copy: () => hub.copy(c), shrink: (mb) => hub.shrink(c, undefined, mb), discord: (mb, ch) => hub.discord(c, undefined, mb, ch), edit: (i) => hub.edit(c.path, i), toast: hub.toast, native: isTauri() }));
  };
  return {
    "make-vertical": (s) => withClip(s.paths[0], (_c, o) => o.vertical?.(hub.settingsMb())),
    "make-gif": (s) => withClip(s.paths[0], (_c, o) => o.gif?.(hub.settingsMb())),
    "copy-caption": (s) => withClip(s.paths[0], (_c, o) => o.caption?.(hub.settingsMb())),
    "export-parts": (s) =>
      withClip(s.paths[0], (c) => {
        const cuts = partCuts(c.markers ?? [], c.duration_seconds);
        if (!cuts.length) return hub.toast("info", "No markers in this clip", "Markers are the moments you mark while recording; this clip has none to cut at.");
        hub.parts(c, cuts);
      }),
    compare: (s) => {
      if (s.paths.length !== 2) return hub.toast("info", "Pick a second clip", "Select two clips (Ctrl+click) and choose Compare side by side.");
      openCompare({ a: s.paths[0], b: s.paths[1], fpsA: find(s.paths[0])?.fps, fpsB: find(s.paths[1])?.fps });
    },
  };
}
