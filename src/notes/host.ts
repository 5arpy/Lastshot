import { createContext, useContext } from "react";
import type { ClipMetadata } from "../lib/types";

/** What the Notes page needs from the app around it (App.tsx hands it in). */
export interface NotesHost {
  clips: ClipMetadata[];
  /** The library has been read (a card is not "missing" before that). */
  libReady: boolean;
  /** Opens a clip or picture in the viewer, optionally at a time or in a new tab. */
  openViewer: (path: string, o?: { at?: number; newTab?: boolean }) => void;
  /** Opens a page or folder: here (this tab) or in a new tab. */
  openAddress: (address: string, newTab?: boolean) => void;
  reveal: (path: string) => void;
  /** Opens any file or folder where the open router says (the viewer, a Notes, text or PDF tab, Files, or Windows' app). */
  openFile: (path: string, o?: { newTab?: boolean; dir?: boolean }) => void;
  /** Windows' default app for a file. */
  openDefault: (path: string) => void;
  toast: (tone: "ok" | "warn" | "err" | "info", title: string, body?: string) => void;
  /** This tab is the one on screen (polling and timers wait when it is not). */
  active: boolean;
}

export const HostCtx = createContext<NotesHost | null>(null);
export const useHost = (): NotesHost => {
  const h = useContext(HostCtx);
  if (!h) throw new Error("Notes host missing");
  return h;
};
