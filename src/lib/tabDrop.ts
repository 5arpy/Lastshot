/**
 * Files dropped on the tab bar: one file opens in a Viewer tab where it was
 * dropped, several become ONE viewer tab with them as its playlist (Shift: a
 * tab each), a folder
 * opens in Files, a project in the Editor, and anything else is named with
 * the reason it cannot be opened. Pure functions here; App.tsx does the
 * opening.
 */
import { VIEWABLE } from "../viewer/viewable";
import { isDocRoute } from "./fileKinds";
import { fileKind, type DroppedItem } from "./files";
import { insertIndex } from "./shell";

/** Above this many tabs from one drop, the user is asked first (Chrome asks too). */
export const MANY_TABS = 10;

export interface Rejected {
  name: string;
  /** Why, in a sentence that starts with the file's kind. */
  why: string;
}
export interface DropPlan {
  /** Videos, songs and pictures: one viewer tab each. */
  media: string[];
  /** Folders: Files. */
  folders: string[];
  /** Markdown, text, code and PDF: a tab each (the open router: Notes, the text tab, a PDF tab). */
  docs: string[];
  /** Editor projects. */
  projects: string[];
  rejected: Rejected[];
}

const baseName = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;
const extOf = (p: string) => (/\.([a-z0-9]+)$/i.exec(p)?.[1] ?? "").toUpperCase();

/** Why Lastshot cannot open this file, in words (never opens a wrong thing, never silent). */
export function whyNot(path: string): string {
  const name = baseName(path);
  const ext = extOf(name);
  const kind = fileKind(name);
  switch (kind) {
    case "video":
      return `${ext} videos can't be played here yet (Lastshot plays MP4, M4V, MOV, MKV and WebM). Convert it, or open it with your video player.`;
    case "audio":
      return `${ext} sound can't be played here yet (Lastshot plays MP3, M4A, AAC, WAV, FLAC, OGG and Opus).`;
    case "picture":
      return `${ext} pictures can't be shown here yet (Lastshot shows PNG, JPG, GIF, WebP, BMP and AVIF).`;
    case "doc":
      return `Lastshot opens PDF, Markdown and text files itself; this kind of document opens in the Windows app (right-click it in Files: Open with Windows app).`;
    case "archive":
      return `It is an archive. Unpack it first, then drop what is inside.`;
    default:
      return ext ? `Lastshot doesn't show ${ext} files: it opens videos, songs, pictures, PDF, Markdown, text and code (and folders). Right-click it in Files for Open with Windows app.` : `It has no file type, so Lastshot can't tell what it is.`;
  }
}

/** Sorts a drop into what opens where, dropping duplicates and keeping the order. */
export function planDrop(items: DroppedItem[]): DropPlan {
  const plan: DropPlan = { media: [], folders: [], docs: [], projects: [], rejected: [] };
  const seen = new Set<string>();
  for (const it of items) {
    const key = it.path.toLowerCase();
    if (!it.path || seen.has(key)) continue;
    seen.add(key);
    if (it.dir) plan.folders.push(it.path);
    else if (/\.lsproj$/i.test(it.path)) plan.projects.push(it.path);
    else if (VIEWABLE.test(it.path)) plan.media.push(it.path);
    else if (isDocRoute(it.path)) plan.docs.push(it.path);
    else plan.rejected.push({ name: baseName(it.path), why: whyNot(it.path) });
  }
  // Explorer hands over the dragged file first: the playlist runs in name order (1, 2, 10), like the folder view.
  const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" }).compare;
  plan.media.sort(byName);
  return plan;
}

/** The toast for what could not be opened: one file says why; several list a few. */
export function rejectedMessage(rejected: Rejected[], total: number): { title: string; body: string } | null {
  if (!rejected.length) return null;
  if (rejected.length === 1 && total === 1) return { title: `Can't open ${rejected[0].name}`, body: rejected[0].why };
  const first = rejected.slice(0, 3).map((r) => `${r.name}: ${r.why}`);
  const more = rejected.length > 3 ? `\nand ${rejected.length - 3} more` : "";
  return {
    title: rejected.length === total ? `Can't open these ${total} files` : `Can't open ${rejected.length} of the ${total} files`,
    body: first.join("\n") + more,
  };
}

/** The tabs of this window on screen, in order: their ids and [left, right]. */
export function tabRects(root: ParentNode = document): { ids: string[]; rects: [number, number][]; pinned: number } {
  const els = Array.from(root.querySelectorAll<HTMLElement>('[data-testid="tab-strip"] [role="tab"]'));
  return {
    ids: els.map((e) => e.dataset.tab ?? ""),
    rects: els.map((e) => {
      const r = e.getBoundingClientRect();
      return [r.left, r.right] as [number, number];
    }),
    pinned: els.filter((e) => e.dataset.pinned === "1").length,
  };
}

/** Where a drop at `x` goes among the tabs: an index (0 = before the first), never inside the pinned ones. */
export function dropSlot(x: number, rects: [number, number][], pinned = 0): number {
  return Math.max(pinned, insertIndex(rects, x));
}
