import type { AppSettings } from "./types";

/** The two plain switches of the welcome, both on by default. */
export interface WelcomeChoices {
  startWithWindows: boolean;
  checkUpdates: boolean;
}
export const WELCOME_DEFAULTS: WelcomeChoices = { startWithWindows: true, checkUpdates: true };

/** The settings the welcome writes (everything else stays as it was). */
export function welcomePatch(c: WelcomeChoices): Partial<AppSettings> {
  return { launchAtStartup: c.startWithWindows, checkUpdatesOnStartup: c.checkUpdates };
}

/** What a startup record says about the last run, for the notice on the next start. */
export interface StartRecord {
  unix: number;
  kind: string;
  previousEndedUnexpectedly?: boolean;
}
export function crashNotice(starts: StartRecord[], seenUnix: number): { key: "crash.restarted" | "crash.unclean"; unix: number } | null {
  const last = starts[starts.length - 1];
  if (!last || last.unix <= seenUnix) return null;
  if (last.kind === "after a crash") return { key: "crash.restarted", unix: last.unix };
  if (last.previousEndedUnexpectedly) return { key: "crash.unclean", unix: last.unix };
  return null;
}
