/** What a running file search says about itself ("Searching Documents... 12,340 files checked"), shared by every Find surface. */
import type { SearchBatch } from "./files";

export interface SearchProgress {
  scanned: number;
  folders: number;
  denied: number;
  /** The folder being read now (or, when done, the first that could not be opened). */
  at: string;
}
export const NO_PROGRESS: SearchProgress = { scanned: 0, folders: 0, denied: 0, at: "" };

/** The next progress from a batch: counts only go up. */
export function advance(prev: SearchProgress, b: Pick<SearchBatch, "scanned" | "folders" | "denied" | "at">): SearchProgress {
  return { scanned: Math.max(prev.scanned, b.scanned ?? 0), folders: Math.max(prev.folders, b.folders ?? 0), denied: Math.max(prev.denied, b.denied ?? 0), at: b.at || prev.at };
}

const nf = (n: number) => n.toLocaleString("en-US");
export const filesChecked = (p: SearchProgress) => `${nf(p.scanned)} ${p.scanned === 1 ? "file" : "files"} checked`;
export const runningText = (place: string, p: SearchProgress, found: number) => `Searching ${place}… ${filesChecked(p)}${found > 0 ? ` · ${nf(found)} found` : ""}`;
export const stoppedText = (p: SearchProgress, found: number) => `Stopped after ${nf(p.scanned)} ${p.scanned === 1 ? "file" : "files"}${found > 0 ? ` · ${nf(found)} found` : ", nothing matched yet"}`;
export const deniedText = (p: SearchProgress) => (p.denied > 0 ? `${nf(p.denied)} ${p.denied === 1 ? "folder" : "folders"} could not be opened` : "");
