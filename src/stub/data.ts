/**
 * Stub data answers the driver needs beyond the clip list (card playlist T34): what the file pickers answer.
 * LS_STUB_MARKER
 */
import { CLIPS } from "./library";

/** The clips the "Add files" picker answers with: two real stub clips (the driver plays them, the list counts them). */
const pickedFiles = (): string[] => CLIPS.filter((c) => /^(Last second flag grab|Replay 2026-12-01)/.test(c.file_name)).map((c) => c.path);

/** `__TAURI__.dialog`: open answers two clips (one folder for a folder picker), save answers nothing (cancelled). */
/** Every picker the page opened, with its options (the driver's `window.__stubDialogs`: a picker's title and start folder can be checked). */
const asked: { kind: string; options: Record<string, unknown> }[] = [];
(window as unknown as { __stubDialogs: typeof asked }).__stubDialogs = asked;
export const stubDialog = {
  open: async (o?: { directory?: boolean; multiple?: boolean }): Promise<string | string[] | null> => {
    asked.push({ kind: "open", options: { ...(o ?? {}) } });
    if (o?.directory) return CLIPS[2].path.replace(/\\[^\\]+$/, "");
    const f = pickedFiles();
    return o?.multiple ? f : (f[0] ?? null);
  },
  save: async (): Promise<string | null> => null,
};
