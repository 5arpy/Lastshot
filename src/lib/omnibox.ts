/**
 * The tab address bar's suggestions: clearly labelled sections, ranked, and
 * never an unrelated list. Like a browser omnibox for what you open, like
 * Explorer's address bar for folders, like PowerToys Run for commands.
 *
 *   Folders          what the typed path resolves to, folder by folder
 *   In this folder   files inside the folder you named
 *   Recent & pinned  your places, by name
 *   Files            a live name search of your usual folders
 *   Pages            Lastshot's own pages and settings
 *   Open tabs        switch to a tab
 *   Commands         only the ones that match (all of them after ">")
 *   Search           when nothing matches: search the PC
 */
import type { Cand, Resolved } from "./pathResolve";
import { displayPath } from "./fileSearch";

export interface OmniRow {
  /** What Enter or a click does. */
  run: () => void;
  /** Ctrl+Enter, Alt+Enter, Ctrl+click, middle-click: the same in a new tab (none: `run`). */
  runNewTab?: () => void;
  label: string;
  /** Grey text after the label (a path, "Switch to tab", a key). */
  hint?: string;
  icon: string;
  section: string;
  /** What Tab puts in the bar (a folder: its path and a closing slash). */
  complete?: string;
  /** Shown, but Enter never picks it first (a create offer, an info line). */
  soft?: boolean;
  /** Only says something (no action). */
  info?: boolean;
}

export const SECTION_ORDER = ["Folders", "In this folder", "Recent & pinned", "Files", "Pages", "Open tabs", "Commands", "Search"] as const;
const CAP: Record<string, number> = { Folders: 6, "In this folder": 6, "Recent & pinned": 3, Files: 5, Pages: 4, "Open tabs": 3, Commands: 5, Search: 3 };
const TOTAL = 16;

/** Sorts rows into their sections (in order), caps each section, keeps each section's own order. */
export function arrange(allRows: readonly OmniRow[], cap: Record<string, number> = CAP): OmniRow[] {
  const out: OmniRow[] = [];
  // "Search the PC" is the way out when nothing else matched, not a standing row.
  const rows = allRows.some((r) => r.section !== "Search") ? allRows.filter((r) => r.section !== "Search") : allRows;
  for (const s of SECTION_ORDER) out.push(...rows.filter((r) => r.section === s).slice(0, cap[s] ?? 5));
  // Rows with a section outside the list go last.
  out.push(...rows.filter((r) => !(SECTION_ORDER as readonly string[]).includes(r.section)));
  return out.slice(0, TOTAL);
}

/** The row Enter picks: the first that is not soft. */
export function firstPick(rows: readonly OmniRow[]): number {
  const i = rows.findIndex((r) => !r.soft && !r.info);
  return i < 0 ? 0 : i;
}

const REC = new Set(["pinned", "recent", "linked", "Save folder"]);

export interface PathDeps {
  openFolder: (path: string, newTab: boolean) => void;
  openFile: (path: string, newTab: boolean) => void;
  /** Library folders can be made here; Windows' own folders are never changed. */
  canCreate: (parent: string) => boolean;
  createFolder: (parent: string, names: string[]) => void;
  /** Icon for a file by its type (viewer, editor, ...). */
  fileIcon: (path: string) => string;
}

const parentLabel = (p: string, name: string) => (name && name.length < 40 ? name : displayPath(p));

/** Rows for what the path resolver found. */
export function pathRows(r: Resolved, d: PathDeps): OmniRow[] {
  const rows: OmniRow[] = [];
  // A place that does not answer: just that, not a share row and a "no folder" row beside it.
  if (r.unreachable) return [{ section: "Folders", label: `${r.unreachable} did not answer`, hint: "Is the computer on, and is the name right?", icon: "folder", soft: true, info: true, run: () => undefined }];
  const folder = (c: Cand, section: string): OmniRow => ({
    section,
    label: c.name,
    hint: displayPath(c.path),
    icon: "folder",
    complete: c.complete,
    run: () => d.openFolder(c.path, false),
    runNewTab: () => d.openFolder(c.path, true),
  });
  for (const c of r.folders) rows.push(folder(c, c.via && REC.has(c.via) ? "Recent & pinned" : "Folders"));
  for (const c of r.files)
    rows.push({
      section: "In this folder",
      label: c.name,
      hint: displayPath(c.path.replace(/\\[^\\]*$/, "")),
      icon: d.fileIcon(c.path),
      complete: c.complete,
      run: () => d.openFile(c.path, false),
      runNewTab: () => d.openFile(c.path, true),
    });
  // Folders inside a named folder come under "Folders" too, files under "In this folder".
  if (r.missing) {
    const m = r.missing;
    const names = [m.name, ...m.rest];
    if (d.canCreate(m.parent)) {
      rows.push({ section: "Folders", label: `No folder named “${m.name}” in ${parentLabel(m.parent, m.parentName)}`, hint: `Create ${names.join("\\")}`, icon: "folder", soft: true, run: () => d.createFolder(m.parent, names) });
    } else {
      rows.push({ section: "Folders", label: `No folder named “${m.name}” in ${parentLabel(m.parent, m.parentName)}`, icon: "folder", soft: true, info: true, run: () => undefined });
    }
  }
  return rows;
}

/** A command (a shortcut with an action) that fits every word typed. */
export function commandMatches<T extends { label: string; keys: string; group?: string; scope: string; mouse?: boolean }>(all: readonly T[], words: string, scopeName: (s: string) => string): T[] {
  const w = words.toLowerCase().split(/\s+/).filter(Boolean);
  if (!w.length) return [...all];
  const score = (s: T) => {
    const label = s.label.toLowerCase();
    const hay = `${label} ${s.group ?? ""} ${scopeName(s.scope)}`.toLowerCase();
    if (!w.every((x) => hay.includes(x))) return -1;
    return (label.startsWith(w[0]) ? 3 : 0) + (w.every((x) => label.includes(x)) ? 2 : 0);
  };
  return all
    .map((s) => ({ s, sc: score(s) }))
    .filter((x) => x.sc >= 0)
    .sort((a, b) => b.sc - a.sc || a.s.label.localeCompare(b.s.label))
    .map((x) => x.s);
}

/** What the bar is asked: ">" and what follows is a command search (the whole list when empty). */
export function parseCommandText(text: string): { command: boolean; words: string } {
  const t = text.trimStart();
  if (t.startsWith(">")) return { command: true, words: t.slice(1).trim() };
  return { command: false, words: text.trim() };
}
