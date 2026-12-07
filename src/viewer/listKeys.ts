/**
 * The rivals' list keys (mpv, VLC, foobar2000, PotPlayer, Windows Media Player), in one place.
 *
 * Two halves, so every key has one rule and a test:
 *  - pure: `listKey` says which command a key in the list means, `positionLine`, `edgeOf`, `parsePasted`
 *    and `missingRows` are the rules;
 *  - the doing: the list panel only calls `listKey` and `sendList`; the viewer mounts `useListCommands`,
 *    which owns every command (paste, save, open, Recycle Bin, missing rows, find, Q, Shift+Home/End/P),
 *    so the panel gains no prop for any of them.
 */
import { createElement, useEffect, useRef, useState, type ReactNode } from "react";
import ConfirmDialog from "../components/ConfirmDialog";
import { isTextField } from "../lib/keyFocus";
import { fs as files } from "../lib/files";
import { recycleSafely } from "../lib/safeDelete";
import { useShortcuts } from "../lib/useShortcuts";
import { ck, CLIPVIEW_SCOPE } from "./clipKeys";
import { baseName, dirOf, type Repeat } from "./playlist";

/** Every key of this file, named once: the menu rows and tooltips read these. */
export const LIST_KEY = {
  first: "Shift+Home",
  last: "Shift+End",
  position: "Shift+P",
  paste: "Ctrl+V",
  save: "Ctrl+S",
  open: "Ctrl+O",
  deleteFile: "Shift+Delete",
  removeMissing: "Ctrl+Shift+Delete",
  find: "Ctrl+F",
  queue: "Q",
} as const;

export type ListCmd =
  | { kind: "paste"; after: number }
  | { kind: "save" }
  | { kind: "open" }
  | { kind: "delete-files"; paths: string[] }
  | { kind: "remove-missing" };

export interface ListKeyCtx {
  items: string[];
  /** The selected row (-1: none). */
  sel: number;
  /** The row of the file on show (-1: none). */
  cur: number;
  /** The rows chosen with Ctrl+A. */
  many?: ReadonlySet<string>;
}

type KeyLike = { key: string; ctrlKey: boolean; metaKey?: boolean; altKey: boolean; shiftKey: boolean };

/** What a key pressed in the list means, or null when it is not one of these. Pure. */
export function listKey(e: KeyLike, c: ListKeyCtx): ListCmd | null {
  if (e.altKey) return null;
  const ctrl = e.ctrlKey || !!e.metaKey;
  const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  const row = c.sel >= 0 ? c.sel : Math.max(0, c.cur);
  if (ctrl && !e.shiftKey && k === "v") return { kind: "paste", after: c.items.length ? row : -1 };
  if (ctrl && !e.shiftKey && k === "s") return { kind: "save" };
  if (ctrl && !e.shiftKey && k === "o") return { kind: "open" };
  if (ctrl && e.shiftKey && k === "Delete") return { kind: "remove-missing" };
  if (!ctrl && e.shiftKey && k === "Delete") {
    const paths = c.many && c.many.size > 1 ? c.items.filter((x) => c.many!.has(x)) : c.sel >= 0 && c.items[c.sel] ? [c.items[c.sel]] : [];
    return paths.length ? { kind: "delete-files", paths } : null;
  }
  return null;
}

/** The first or last item of the list the viewer counts. */
export const edgeOf = (items: string[], which: "first" | "last"): string | null => (items.length ? items[which === "first" ? 0 : items.length - 1] : null);

/** "2 of 5 · Ace round 14.mp4 · next: Clutch 1v3 on Mirage.mp4" (what Shift+P shows, the panel shut or not). */
export function positionLine(items: string[], current: string, o: { repeat?: Repeat; shuffle?: boolean } = {}): string {
  const i = items.indexOf(current);
  const name = baseName(current);
  if (i < 0) return items.length ? `${items.length} in the list · ${name} is not one of them` : `${name} · no list`;
  const head = `${i + 1} of ${items.length} · ${name}`;
  if (o.repeat === "one") return `${head} · repeating this one`;
  if (o.shuffle) return `${head} · next: shuffled`;
  const next = items[i + 1] ?? (o.repeat === "all" ? items[0] : undefined);
  return next && next !== current ? `${head} · next: ${baseName(next)}` : `${head} · the last one`;
}

/** The paths on the clipboard as text: one per line, quotes and file:/// links undone. Empty lines and non-paths drop out. */
export function parsePasted(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    let s = raw.trim().replace(/^"(.*)"$/, "$1").trim();
    if (/^file:\/\//i.test(s)) {
      try {
        s = decodeURIComponent(s.replace(/^file:\/\/\/?/i, "")).replace(/\//g, "\\");
      } catch {
        continue;
      }
    }
    if (/^[a-z]:[\\/]/i.test(s) || /^\\\\[^\\]+\\/.test(s)) out.push(s.replace(/\//g, "\\"));
  }
  return [...new Set(out)];
}

/** The listed files that could not be opened, in list order. */
export const missingRows = (items: string[], missing: ReadonlySet<string>): string[] => items.filter((x) => missing.has(x));

/** Where the add goes: after the row (`after`), or at the end for an empty list. */
export const insertAt = (items: string[], after: number): number | undefined => (after < 0 || after >= items.length ? undefined : after + 1);

// ------------------------------------------------------------------ the doing

const EVT = "lastshot:list-cmd";
/** The list panel hands a command to the viewer (which owns the list). */
export const sendList = (cmd: ListCmd) => window.dispatchEvent(new CustomEvent<ListCmd>(EVT, { detail: cmd }));

async function itExists(path: string): Promise<boolean> {
  const dir = dirOf(path);
  if (!dir || dir === path) return false;
  const here = await files.listDir(dir).catch(() => null);
  const want = baseName(path).toLowerCase();
  return !!here && here.some((e) => e.name.toLowerCase() === want);
}

export interface ListDeps {
  items: string[];
  path: string;
  missing: ReadonlySet<string>;
  repeat: Repeat;
  shuffle: boolean;
  /** The viewer's own keys are on (not typing, no dialog over it). */
  keysOn: () => boolean;
  say: (m: string, act?: { label: string; run: () => void }) => void;
  play: (p: string) => void;
  addMedia: (paths: string[], play: boolean, at?: number) => number | void;
  expand: (things: { path: string; dir?: boolean }[]) => Promise<{ media: string[] }>;
  reorder: (list: string[], label?: string) => void;
  undo: () => void;
  saveList: () => void;
  openList: () => void;
  forget: (p: string) => void;
  /** Puts files brought back from the Recycle Bin into the list again, each where it sat (index; -1: the end). */
  unforget: (back: [string, number][]) => void;
}

/** Mounts every list command and key; returns the dialog (if one is open) for the viewer to draw. */
export function useListCommands(d: ListDeps): ReactNode {
  const dep = useRef(d);
  dep.current = d;
  const [ask, setAsk] = useState<string[] | null>(null);

  useShortcuts(CLIPVIEW_SCOPE, [
    {
      ...ck("list-first"),
      run: () => go("first"),
      when: () => d.keysOn() && d.items.length > 0,
    },
    {
      ...ck("list-last"),
      run: () => go("last"),
      when: () => d.keysOn() && d.items.length > 0,
    },
    { ...ck("list-position"), run: () => dep.current.say(positionLine(dep.current.items, dep.current.path, dep.current), undefined), when: d.keysOn },
  ]);
  function go(which: "first" | "last") {
    const x = dep.current;
    const to = edgeOf(x.items, which);
    if (!to) return;
    if (to === x.path) x.say(which === "first" ? "Already the first one" : "Already the last one");
    else x.play(to);
  }

  useEffect(() => {
    const paste = async (after: number) => {
      const x = dep.current;
      let paths: string[] = [];
      try {
        paths = (await files.clipboardFiles()).paths;
      } catch {
        /* no copied files: try text */
      }
      if (!paths.length) {
        const text = await files.clipboardText();
        paths = parsePasted(text);
        if (!paths.length) return x.say(text.trim() ? "That is not a file path" : "Nothing to paste: copy files or a path first");
        const there = await Promise.all(paths.map(itExists));
        const gone = paths.filter((_, i) => !there[i]);
        paths = paths.filter((_, i) => there[i]);
        if (gone.length) x.say(`Not there: ${gone.length === 1 ? gone[0] : `${gone.length} of the pasted paths (${gone[0]} ...)`}`);
        if (!paths.length) return;
      }
      const { media } = await x.expand(paths.map((p) => ({ path: p })));
      if (!media.length) return x.say("Nothing to play in what was pasted");
      dep.current.addMedia(media, false, insertAt(dep.current.items, after));
    };
    const on = (ev: Event) => {
      const c = (ev as CustomEvent<ListCmd>).detail;
      const x = dep.current;
      if (c.kind === "paste") void paste(c.after);
      else if (c.kind === "save") x.saveList();
      else if (c.kind === "open") x.openList();
      else if (c.kind === "delete-files") setAsk(c.paths);
      else if (c.kind === "remove-missing") {
        const gone = missingRows(x.items, x.missing);
        if (!gone.length) return x.say("No missing files");
        const drop = new Set(gone);
        x.reorder(x.items.filter((p) => !drop.has(p)), `Remove ${gone.length} missing ${gone.length === 1 ? "file" : "files"}`);
        x.say(`Removed ${gone.length} missing ${gone.length === 1 ? "file" : "files"}`, { label: "Undo", run: () => dep.current.undo() });
      }
    };
    window.addEventListener(EVT, on);
    return () => window.removeEventListener(EVT, on);
  }, []);

  // Ctrl+F with focus in the side panel: the Search box, its text selected. Q on a focused Folder row: add it.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      const side = t?.closest?.('[data-testid="viewer-side"]');
      if (!side || e.altKey) return;
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === "f") {
        // In the Playlist tab Ctrl+F is the playlist's own search box; elsewhere the Folder tab's.
        const box = t?.closest("[data-playlist]") ? side.querySelector<HTMLInputElement>('[data-testid="playlist-search"]') : side.querySelector<HTMLInputElement>('[data-testid="search-input"]');
        e.preventDefault();
        e.stopPropagation();
        if (box) {
          box.focus();
          box.select();
        } else dep.current.say("Search is on the Folder tab");
        return;
      }
      if (e.key.toLowerCase() === "q" && !e.ctrlKey && !e.metaKey && !e.shiftKey && !isTextField(t) && !t?.closest("[data-playlist]")) {
        // The row with the keys: under the focus, else the selected one (the explorer keeps its focus row as state, not in the DOM).
        const row = t?.closest<HTMLElement>("[data-entry]") ?? side.querySelector<HTMLElement>('[data-entry][aria-selected="true"]');
        const p = row?.getAttribute("data-entry");
        if (!p) return;
        e.preventDefault();
        e.stopPropagation();
        void dep.current.expand([{ path: p }]).then(({ media }) => {
          if (!media.length) return dep.current.say(`${baseName(p)}: nothing Lastshot plays there`);
          dep.current.addMedia(media, false);
        });
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  if (!ask) return null;
  const one = ask.length === 1;
  const names = ask.map(baseName);
  const run = async () => {
    const x = dep.current;
    setAsk(null);
    try {
      const r = await recycleSafely(ask);
      const gone = [...r.recycled, ...r.deleted];
      const at = new Map(gone.map((p) => [p, x.items.indexOf(p)] as const));
      gone.forEach((p) => x.forget(p));
      // The file on show was one of them: the viewer moves on to the next row (else the one before) instead of keeping a deleted picture.
      if (gone.includes(x.path)) {
        const rest = x.items.filter((p) => !gone.includes(p));
        const i = x.items.indexOf(x.path);
        const next = rest.find((p) => x.items.indexOf(p) > i) ?? rest[rest.length - 1];
        if (next) x.play(next);
      }
      const said = `${r.deleted.length ? "Deleted" : "Recycle Bin"}: ${gone.length === 1 ? baseName(gone[0]) : `${gone.length} files`}`;
      // A file in the Recycle Bin comes back with Undo (same place in the list); one deleted for good cannot.
      if (gone.length && !r.deleted.length && r.recycled.length) {
        x.say(said, {
          label: "Undo",
          run: () => {
            void files
              .restore(r.recycled)
              .then((back) => {
                if (!back.length) return dep.current.say("They are no longer in the Recycle Bin");
                dep.current.unforget(back.map((p) => [p, at.get(p) ?? -1] as [string, number]));
                dep.current.say(back.length === 1 ? `Restored ${baseName(back[0])}` : `Restored ${back.length} files`);
              })
              .catch((e) => dep.current.say(`Could not restore: ${String(e)}`));
          },
        });
      } else if (gone.length) x.say(said);
    } catch (e) {
      x.say(`Could not delete: ${String(e)}`);
    }
  };
  return createElement(ConfirmDialog, {
    title: one ? `Delete ${names[0]}?` : `Delete ${ask.length} files?`,
    body: one ? "It goes to the Recycle Bin" : `They go to the Recycle Bin: ${names.slice(0, 3).join(", ")}${names.length > 3 ? ` and ${names.length - 3} more` : ""}.`,
    confirmLabel: one ? "Delete the file" : `Delete ${ask.length} files`,
    danger: true,
    onConfirm: () => void run(),
    onCancel: () => setAsk(null),
  });
}

/** The second line of a list row's tooltip: the keys that work on the list, named once (T52-T59). */
export const ROW_KEYS = `Delete: off the list · ${LIST_KEY.deleteFile}: the file to the Recycle Bin · ${LIST_KEY.paste}: paste files or a path · ${LIST_KEY.save} / ${LIST_KEY.open}: save / open M3U · ${LIST_KEY.removeMissing}: drop missing files · ${LIST_KEY.first} / ${LIST_KEY.last}: first / last · ${LIST_KEY.position}: where am I`;
