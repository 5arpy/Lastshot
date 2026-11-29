/**
 * Permanent delete (Shift+Delete): the words and the maths shared by every
 * place that can delete files (Clips, the viewer). The confirm popup is
 * `components/PermanentDelete.tsx`; the delete itself is `lastshot.deleteItemsPermanently`.
 */

import { errSentence } from "./errors";

export interface DeleteFailure {
  path: string;
  error: string;
}
export interface DeleteReport {
  deleted: number;
  failed: DeleteFailure[];
}

export const baseOf = (p: string): string => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;

/** "clip.mp4" for one, "3 items" for several. */
export function itemsLabel(n: number, firstName?: string): string {
  return n === 1 && firstName ? firstName : `${n} items`;
}

/** The names the popup lists: the first few, then "and N more". */
export function namesPreview(names: string[], max = 5): { shown: string[]; more: number } {
  return { shown: names.slice(0, max), more: Math.max(0, names.length - max) };
}

/** The toast for a finished permanent delete: never a silent partial result. */
export function describeDelete(total: number, report: DeleteReport, max = 3): { tone: "ok" | "warn" | "err"; title: string; body?: string } {
  if (!report.failed.length) {
    return { tone: "ok", title: `Deleted ${report.deleted === 1 ? "1 item" : `${report.deleted} items`} permanently`, body: "This can't be undone." };
  }
  const lines = report.failed.slice(0, max).map((f) => `${baseOf(f.path)}: ${errSentence(f.error)}`);
  if (report.failed.length > max) lines.push(`and ${report.failed.length - max} more not deleted`);
  const title = report.deleted
    ? `Deleted ${report.deleted} of ${total} items; ${report.failed.length} could not be deleted`
    : `Could not delete ${report.failed.length === 1 ? baseOf(report.failed[0].path) : `${report.failed.length} items`}`;
  return { tone: report.deleted ? "warn" : "err", title, body: lines.join("\n") };
}
