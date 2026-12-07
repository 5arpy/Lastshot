/**
 * The one safe delete path for every place that deletes files (Files, the
 * viewer, the playlist's file actions, the editor's discard, undo of a copy).
 *
 * - Items on a drive with a Recycle Bin go there (Undo can bring them back).
 * - Items on a drive without one (a USB stick, a network share, or the bin
 *   turned off for that drive) are never deleted silently: the app asks
 *   "delete for good?" first, naming them; a No leaves them where they are.
 * - The backend refuses too (`recycle` never deletes for good), so a caller
 *   that skips this path still cannot lose a file without a question.
 *
 * The question is one popup per window (`DeleteAskHost`), asked through a
 * small store so any component can await it.
 */
import { lastshot } from "./bridge";
import { describeDelete, type DeleteReport } from "./permDelete";

export const NO_BIN_ERR = "no-recycle-bin";

/** The paths a backend `no-recycle-bin` error names (empty when it is another error). */
export function noBinPaths(err: unknown): string[] {
  const s = String(err).replace(/^Error:\s*/, "");
  if (!s.startsWith(NO_BIN_ERR)) return [];
  return s.split("\n").slice(1).filter(Boolean);
}

export interface Ask {
  paths: string[];
  reason: string;
  resolve: (yes: boolean) => void;
}
let current: Ask | null = null;
const subs = new Set<() => void>();
const emit = () => subs.forEach((f) => f());
export const deleteAsk = {
  get: () => current,
  subscribe: (f: () => void) => {
    subs.add(f);
    return () => void subs.delete(f);
  },
  answer: (yes: boolean) => {
    const a = current;
    current = null;
    emit();
    a?.resolve(yes);
  },
};

/** Asks (one popup) whether these items, which have no Recycle Bin, may be deleted for good. */
export function askDeleteForGood(paths: string[]): Promise<boolean> {
  // A second question while one is open: the first one is answered No (nothing is lost).
  if (current) deleteAsk.answer(false);
  return new Promise((resolve) => {
    current = {
      paths,
      reason:
        paths.length === 1
          ? "This file's drive has no Recycle Bin (a USB stick, a network share, or the bin is turned off there), so it can't be put back."
          : "These are on a drive with no Recycle Bin (a USB stick, a network share, or the bin is turned off there), so they can't be put back.",
      resolve,
    };
    emit();
  });
}

export interface RecycleResult {
  /** Went to the Recycle Bin (Undo can restore these). */
  recycled: string[];
  /** Deleted for good after a Yes. */
  deleted: string[];
  /** Left where they were (a No, or they could not be deleted). */
  kept: string[];
  /** The permanent part's report, for a toast. */
  report: DeleteReport | null;
}

/**
 * Deletes `paths` the safe way: to the Recycle Bin, and for good only after
 * a Yes for the items that have no bin. Throws only for real errors (in use,
 * access denied), with the recycled part already done.
 */
export async function recycleSafely(paths: string[], ask: (noBin: string[]) => Promise<boolean> = askDeleteForGood): Promise<RecycleResult> {
  const out: RecycleResult = { recycled: [], deleted: [], kept: [], report: null };
  if (!paths.length) return out;
  const noBin = new Set((await lastshot.withoutRecycleBin(paths).catch(() => [] as string[])).map((p) => p.toLowerCase()));
  const toBin = paths.filter((p) => !noBin.has(p.toLowerCase()));
  let forGood = paths.filter((p) => noBin.has(p.toLowerCase()));
  if (toBin.length) {
    try {
      await lastshot.recycleItems(toBin);
      out.recycled = toBin;
    } catch (e) {
      // The backend found more without a bin than the check did (a drive changed): ask for those too.
      const more = noBinPaths(e);
      if (!more.length) throw e;
      const late = new Set(more.map((p) => p.toLowerCase()));
      out.recycled = toBin.filter((p) => !late.has(p.toLowerCase()));
      forGood = [...forGood, ...more];
    }
  }
  if (forGood.length) {
    if (await ask(forGood)) {
      const report = await lastshot.deleteItemsPermanently(forGood);
      out.report = report;
      const failed = new Set(report.failed.map((f) => f.path.toLowerCase()));
      out.deleted = forGood.filter((p) => !failed.has(p.toLowerCase()));
      out.kept = forGood.filter((p) => failed.has(p.toLowerCase()));
    } else out.kept = forGood;
  }
  return out;
}

/** A toast for a finished safe delete (title, body, tone). */
export function describeRecycle(r: RecycleResult): { tone: "ok" | "warn" | "err" | "info"; title: string; body?: string } {
  const n = (k: number) => `${k} ${k === 1 ? "item" : "items"}`;
  if (r.report && r.report.failed.length) return describeDelete(r.deleted.length + r.report.failed.length, r.report);
  if (r.recycled.length && r.deleted.length) return { tone: "warn", title: `Moved ${n(r.recycled.length)} to the Recycle Bin, deleted ${n(r.deleted.length)} for good`, body: "Ctrl+Z puts back the ones in the Recycle Bin." };
  if (r.deleted.length) return { tone: "warn", title: `Deleted ${n(r.deleted.length)} permanently`, body: "This can't be undone." };
  if (r.recycled.length && r.kept.length) return { tone: "warn", title: `Moved ${n(r.recycled.length)} to the Recycle Bin`, body: `${n(r.kept.length)} kept (no Recycle Bin on that drive). Ctrl+Z puts the others back.` };
  if (r.recycled.length === 1) return { tone: "warn", title: "Moved to the Recycle Bin", body: `${r.recycled[0].split(/[\\/]/).pop()}. Ctrl+Z puts it back.` };
  if (r.recycled.length) return { tone: "warn", title: `Moved ${n(r.recycled.length)} to the Recycle Bin`, body: "Ctrl+Z puts them back." };
  return { tone: "info", title: "Nothing was deleted" };
}
