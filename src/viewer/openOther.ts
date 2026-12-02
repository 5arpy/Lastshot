/**
 * When the viewer's list would hand a file to another app, it asks first
 * (the pref "Ask before opening files in other apps", on by default, with a
 * "don't ask again" box). Programs and scripts always ask, with no box, even
 * when the pref is off: a double-click in a list must never start a program.
 */
import { confirmAsk } from "../lib/confirm";
import { readPrefs, writePrefs, type ViewerPrefs } from "./prefs";

const PROGRAM = /\.(exe|msi|bat|cmd|ps1|vbs|js|scr|lnk|com|jar|reg|hta|wsf|cpl|pif)$/i;
export const isProgram = (name: string) => PROGRAM.test(name);

/** Whether to ask, and whether the question may carry "don't ask again". Pure. */
export function askPlan(name: string, prefs: Pick<ViewerPrefs, "askOther">): { ask: boolean; skippable: boolean } {
  if (isProgram(name)) return { ask: true, skippable: false };
  return { ask: prefs.askOther, skippable: true };
}

/** Resolves true when the file may be opened in its own app. */
export async function mayOpenInOtherApp(name: string): Promise<boolean> {
  const plan = askPlan(name, readPrefs());
  if (!plan.ask) return true;
  const program = isProgram(name);
  return confirmAsk({
    title: program ? `Run “${name}”?` : `Open “${name}” in its own app?`,
    body: program ? "This is a program or script. Lastshot would start it outside the viewer." : "Lastshot can't show this kind of file.",
    confirmLabel: program ? "Run it" : "Open in its app",
    danger: program,
    dontAsk: plan.skippable ? "Don't ask again" : undefined,
    onDontAsk: () => writePrefs({ askOther: false }),
  });
}
