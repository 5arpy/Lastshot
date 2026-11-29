/**
 * The error actions that work the same from any window: they open a page,
 * never change anything (EC1). Try again and Show in Explorer belong to the
 * place that failed, so the place passes them in.
 */
import { errText, explainError, FIX_LABEL, type ErrContext, type Explained, type FixId } from "./errors";
import { openPage } from "./shell";

/** One of Windows' own Settings pages (a closed list in errors.rs). */
export function openWindowsPage(page: "storage" | "camera" | "microphone"): Promise<void> {
  const t = window.__TAURI__;
  if (!t) return Promise.resolve();
  return t.core.invoke<void>("open_windows_page", { page });
}

/** The event a window's toast stack listens to (the main window: App.tsx). */
export const TOAST_EVENT = "lastshot:toast";

/** A fix that could not open its page says so, never a click that does nothing. */
const said = (what: string) => (e: unknown) =>
  window.dispatchEvent(new CustomEvent(TOAST_EVENT, { detail: { tone: "err", title: `Could not open ${what}`, body: errText(e) } }));

/** The action for a fix that needs nothing from the place, or null. */
export function genericFix(id: FixId): (() => void) | null {
  switch (id) {
    case "free-space":
      return () => void openWindowsPage("storage").catch(said("Windows' storage settings"));
    case "other-drive":
      return () => void openPage("lastshot://settings/storage#save-location");
    case "encoder-settings":
      return () => {
        // The "Encode with" row is under Encoder hardware: open that section first (ui.tsx useAdvanced).
        try {
          localStorage.setItem("lastshot.adv.encoder-hardware", "1");
        } catch {
          /* the page still opens */
        }
        void openPage("lastshot://settings/recording#encode-with");
      };
    case "camera-privacy":
      return () => void openWindowsPage("camera").catch(said("Windows' camera privacy settings"));
    case "mic-privacy":
      return () => void openWindowsPage("microphone").catch(said("Windows' microphone privacy settings"));
    default:
      return null;
  }
}

export interface FixAction {
  id: FixId;
  label: string;
  run: () => void;
}

/**
 * The actions an error offers here, best first: the place's own (Try again,
 * Show in Explorer) where it has them, else the ones that open a page.
 */
export function fixActions(fixes: FixId[], own: Partial<Record<FixId, () => void>> = {}): FixAction[] {
  const out: FixAction[] = [];
  for (const id of fixes) {
    const run = own[id] ?? genericFix(id);
    if (run) out.push({ id, label: FIX_LABEL[id], run });
  }
  return out;
}

/**
 * The fix buttons a card or a toast shows, best first, at most `max`. The
 * place's own actions (Try again, Show in Explorer) are always kept, even when
 * the kind does not list them or lists them third (a full drive: Free up
 * space, Pick another drive, Try again); the ones that only open a page fill
 * the room that is left. A cancel offers nothing.
 */
export function pickFixes(ex: Pick<Explained, "fixes" | "info">, own: Partial<Record<FixId, () => void>> = {}, max = 3): FixAction[] {
  if (ex.info) return [];
  const ids = [...ex.fixes];
  for (const id of Object.keys(own) as FixId[]) if (own[id] && !ids.includes(id)) ids.push(id);
  const all = fixActions(ids, own);
  const mine = (f: FixAction) => !!own[f.id];
  let room = Math.max(0, max - all.filter(mine).length);
  return all.filter((f) => mine(f) || room-- > 0);
}

/**
 * A toast's actions for an error: the best fix as its button, the others
 * quieter (a full drive on a save: Free up space, then Pick another drive,
 * then Try again).
 */
export function errorToast(e: unknown, opts: { path?: string; context?: ErrContext; retry?: () => void } = {}) {
  const ex = explainError(e, opts);
  const [first, ...rest] = pickFixes(ex, opts.retry ? { retry: opts.retry } : {});
  return {
    ex,
    action: first ? { label: first.label, run: first.run } : undefined,
    more: rest.length ? rest.map((f) => ({ label: f.label, run: f.run })) : undefined,
  };
}
