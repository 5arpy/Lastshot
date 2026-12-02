import { useState, type MouseEvent, type ReactNode } from "react";
import PopMenu, { type PopMenuItem } from "./PopMenu";
import { buildClipMenuTree, subjectOf, type ClipHandlers, type Surface } from "../lib/clipActions";
import { sharedHandlers } from "../lib/clipOps";
import { shareVerbHandlers } from "../lib/shareHub";
import type { ClipMetadata } from "../lib/types";
import { lastshot } from "../lib/bridge";

/**
 * The right-click menu of one library clip on a surface that is not the file
 * manager (Home's cards, the hub's tiles, ...): built from the one registry, so
 * the order, words and keys are the Files menu's. A surface passes only what is
 * its own window's (how it opens a clip, how it goes to the editor); copying,
 * pinning, starring, revealing and the share verbs are shared.
 */
export function useClipMenu(opts: {
  surface: Surface;
  say: (tone: "ok" | "warn" | "err" | "info", title: string, body?: string) => void;
  changed?: () => void;
  /** This window's own handlers for a clip (open, open-editor, copy-discord...). */
  own: (clip: ClipMetadata) => ClipHandlers;
  /** The window has the share hub (the main window); the hub window does not. */
  share?: boolean;
  onClose?: () => void;
}): { open: (e: MouseEvent, clip: ClipMetadata) => void; node: ReactNode } {
  const [at, setAt] = useState<{ x: number; y: number; clip: ClipMetadata; shift: boolean } | null>(null);
  const open = (e: MouseEvent, clip: ClipMetadata) => {
    e.preventDefault();
    e.stopPropagation();
    // A clip still being written has no menu yet (nothing in it can run).
    if (clip.writing) return opts.say("info", "Still being saved", "Its menu is there when the file is done.");
    setAt({ x: e.clientX, y: e.clientY, clip, shift: e.shiftKey });
  };
  let node: ReactNode = null;
  if (at) {
    const { clip } = at;
    const handlers: ClipHandlers = {
      ...sharedHandlers({ say: opts.say, changed: opts.changed }),
      ...(opts.share ? shareVerbHandlers((p) => (p === clip.path ? clip : undefined)) : {}),
      ...opts.own(clip),
    };
    const subject = subjectOf([clip.path], { library: () => true, starred: clip.favorite, native: lastshot.isTauri(), shift: at.shift });
    const items = buildClipMenuTree(opts.surface, subject, handlers) as PopMenuItem[];
    node = <PopMenu at={at} label={clip.title || clip.file_name} items={items} onClose={() => (setAt(null), opts.onClose?.())} />;
  }
  return { open, node };
}
