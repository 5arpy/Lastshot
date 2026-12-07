/**
 * The note editor: a column of blocks. A text block shows as it reads and
 * becomes a plain text box when clicked (the Markdown stays visible and
 * editable, like a source editor, but only for the block you are in). Cards
 * (clips, files, folders) sit between text blocks. Everything works from the
 * keyboard: Enter starts a new block or continues a list, Backspace at the
 * start joins, Up/Down at the edges walk between blocks, Alt+Up/Down moves a
 * block, Ctrl+B/I/E/K format, Ctrl+Enter ticks a task, `/` opens the block
 * menu, `[[` links a note. One undo stack for the whole note lives in the
 * page; this component only reports changes.
 */
import { isTextField } from "../lib/keyFocus";
import { forwardRef, memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { keyHint } from "../lib/shortcuts";
import { fs, droppedPaths } from "../lib/files";
import { isTauri, assetUrl } from "../lib/bridge";
import { keyOf } from "../lib/libraryStore";
import { cn } from "../utils/cn";
import { VIEWABLE } from "../viewer/viewable";
import { cardFields, cardRaw, headings, listLine, makeTask, nextPrefix, parseDoc, serializeDoc, toggleTask, type Block, type CardKind, type Doc } from "./md";
import { RenderBlock, type RenderCtx } from "./render";
import { ClipCard, FileCard, FolderBlock } from "./cards";
import { notesApi, type NoteInfo } from "./api";
import { useHost } from "./host";
import { popMenu } from "./menu";
import { ClipPicker } from "./pickers";
import { Portal } from "../lib/layers";

export interface Sel {
  block: number;
  caret: number;
}
export interface Sidecar {
  pinned?: boolean;
  /** When each live folder in this note was last looked at (ms), by path. */
  seen?: Record<string, number>;
  [k: string]: unknown;
}

export interface EditorHandle {
  focusBlock: (block: number, caret?: number) => void;
  /** Index of the text block that holds this heading (for the outline). */
  scrollToBlock: (block: number) => void;
  focusEnd: () => void;
  insertRaws: (raws: string[], after?: number) => void;
}

interface Props {
  text: string;
  onChange: (text: string, o?: { sel?: Sel; coalesce?: string }) => void;
  noteId: string;
  dir: string;
  sidecar: Sidecar;
  onSidecar: (s: Sidecar) => void;
  notes: NoteInfo[];
  readOnly?: boolean;
  onOpenNote: (nameOrId: string, newTab: boolean) => void;
  onTag: (tag: string) => void;
  onUndo: () => void;
  onRedo: () => void;
  /** Where the caret should go (after an undo, a click in the outline). */
  focusReq: (Sel & { nonce: number }) | null;
  /** The note's name: a first line that is just "# name" is the page title, shown once. */
  titleName?: string;
}

// ------------------------------------------------------------ small helpers

/** Blocks drawn at once when a note opens, then per slice after (a 5 MB note never holds the window). */
const FIRST_BLOCKS = 150;
const MORE_BLOCKS = 300;
const BLANK_SPLIT = /\n[ \t]*\n+/;
const BLANK_LINE = /\n[ \t]*\n/;
const lineStart = (t: string, i: number) => t.lastIndexOf("\n", i - 1) + 1;
const lineEnd = (t: string, i: number) => {
  const e = t.indexOf("\n", i);
  return e < 0 ? t.length : e;
};
const today = () => new Date().toISOString().slice(0, 10);

/** The pixel position of a caret inside a textarea (a hidden copy measures it). */
function caretXY(ta: HTMLTextAreaElement, index: number): { x: number; y: number; h: number } {
  const cs = getComputedStyle(ta);
  const m = document.createElement("div");
  for (const p of ["fontFamily", "fontSize", "fontWeight", "lineHeight", "letterSpacing", "paddingTop", "paddingLeft", "paddingRight", "paddingBottom", "borderLeftWidth", "boxSizing", "tabSize"] as const) m.style[p] = cs[p];
  m.style.cssText += ";position:absolute;visibility:hidden;white-space:pre-wrap;overflow-wrap:break-word;top:0;left:0;";
  m.style.width = `${ta.clientWidth}px`;
  m.textContent = ta.value.slice(0, index);
  const s = document.createElement("span");
  s.textContent = "​";
  m.appendChild(s);
  document.body.appendChild(m);
  const r = { x: s.offsetLeft, y: s.offsetTop, h: parseFloat(cs.lineHeight) || 20 };
  m.remove();
  const b = ta.getBoundingClientRect();
  return { x: b.left + r.x, y: b.top + r.y - ta.scrollTop, h: r.h };
}

/** A path as a card block's text. */
export function cardForPath(path: string, dir: boolean, clips: { path: string; title: string; duration_seconds: number; size_bytes: number; created_unix_ms: number }[]): string {
  if (dir) return cardRaw("folder", { path, sort: "date", order: "desc" });
  const k = keyOf(path);
  const c = clips.find((x) => keyOf(x.path) === k);
  if (c) return cardRaw("clip", { path: c.path, title: c.title, len: c.duration_seconds.toFixed(1), size: c.size_bytes, made: c.created_unix_ms });
  if (VIEWABLE.test(path) && /\.(mp4|m4v|mov|mkv|webm|mp3|m4a|aac|wav|flac|ogg|opus)$/i.test(path)) return cardRaw("clip", { path, title: path.split(/[\\/]/).pop() });
  return cardRaw("file", { path });
}

// ------------------------------------------------------------ slash menu

interface Cmd {
  id: string;
  label: string;
  hint: string;
  words: string;
  /** Text that replaces the "/word" (a block start), with the caret at `|` if present. */
  insert?: string;
  card?: "clip" | "file" | "folder";
}
const COMMANDS: Cmd[] = [
  { id: "h1", label: "Heading 1", hint: "#", words: "heading title h1 big", insert: "# |" },
  { id: "h2", label: "Heading 2", hint: "##", words: "heading h2 section", insert: "## |" },
  { id: "h3", label: "Heading 3", hint: "###", words: "heading h3 small", insert: "### |" },
  { id: "ul", label: "Bullet list", hint: "-", words: "bullet list unordered", insert: "- |" },
  { id: "ol", label: "Numbered list", hint: "1.", words: "numbered ordered list", insert: "1. |" },
  { id: "todo", label: "To-do list", hint: "- [ ]", words: "todo task checklist checkbox", insert: "- [ ] |" },
  { id: "quote", label: "Quote", hint: ">", words: "quote callout", insert: "> |" },
  { id: "code", label: "Code block", hint: "```", words: "code fence snippet", insert: "```\n|\n```" },
  { id: "hr", label: "Divider", hint: "---", words: "divider line rule hr", insert: "---" },
  { id: "table", label: "Table", hint: "| |", words: "table grid", insert: "| Column | Column | Column |\n| --- | --- | --- |\n| | | |" },
  { id: "time", label: "Time in a clip", hint: "[1:42]", words: "timestamp time moment", insert: "[|0:00]" },
  { id: "date", label: "Today's date", hint: "", words: "date today", insert: `${today()}|` },
  { id: "link", label: "Link to a note", hint: "[[", words: "link wiki note reference", insert: "[[|" },
  { id: "clip", label: "Clip card", hint: "from your library", words: "clip video card library", card: "clip" },
  { id: "file", label: "File card", hint: "any file on this PC", words: "file card path attach", card: "file" },
  { id: "folder", label: "Live folder", hint: "browse a folder here", words: "folder live files browser", card: "folder" },
];

interface Suggest {
  kind: "slash" | "wiki";
  /** The text range to replace: from "/" or "[[" to the caret. */
  from: number;
  query: string;
  index: number;
  x: number;
  y: number;
  block: number;
}

// ------------------------------------------------------------ a text block being edited

interface EditProps {
  raw: string;
  block: number;
  first: boolean;
  autoFocus?: { caret: number; nonce: number } | null;
  onRaw: (raw: string, caret: number) => void;
  onKey: (e: React.KeyboardEvent<HTMLTextAreaElement>, ta: HTMLTextAreaElement) => void;
  onBlurOut: () => void;
  onPaste: (e: React.ClipboardEvent<HTMLTextAreaElement>) => void;
  onSuggestCheck: (ta: HTMLTextAreaElement) => void;
  readOnly?: boolean;
}

function BlockEdit({ raw, block, first, autoFocus, onRaw, onKey, onBlurOut, onPaste, onSuggestCheck, readOnly }: EditProps) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const fit = () => {
    const ta = ref.current;
    if (!ta) return;
    ta.style.height = "0px";
    ta.style.height = `${ta.scrollHeight}px`;
  };
  useLayoutEffect(fit, [raw]);
  useEffect(() => {
    const ta = ref.current;
    if (!ta || !autoFocus) return;
    ta.focus({ preventScroll: false });
    const c = Math.max(0, Math.min(raw.length, autoFocus.caret));
    ta.setSelectionRange(c, c);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoFocus?.nonce]);
  return (
    <textarea
      ref={ref}
      data-note-block={block}
      value={raw}
      readOnly={readOnly}
      rows={1}
      spellCheck
      aria-label="Note text"
      placeholder={first ? "Write here. Press / for blocks, or drop a clip or file." : "Type, or press / for blocks"}
      onChange={(e) => {
        onRaw(e.target.value, e.target.selectionStart);
        onSuggestCheck(e.target);
      }}
      onKeyDown={(e) => onKey(e, e.currentTarget)}
      onKeyUp={(e) => (e.key.startsWith("Arrow") || e.key === "Backspace") && onSuggestCheck(e.currentTarget)}
      onBlur={onBlurOut}
      onPaste={onPaste}
      className="block w-full resize-none overflow-hidden border-0 bg-transparent p-0 text-[inherit] leading-[inherit] text-ink outline-none placeholder:text-ink-5"
      style={{ font: "inherit", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}
    />
  );
}

// ------------------------------------------------------------ the editor

const NoteEditor = forwardRef<EditorHandle, Props>(function NoteEditor(props, handle) {
  const { text, onChange, noteId, dir, sidecar, onSidecar, notes, readOnly, onOpenNote, onTag, onUndo, onRedo, focusReq } = props;
  const host = useHost();
  const doc = useMemo(() => parseDoc(text), [text]);
  const docRef = useRef(doc);
  docRef.current = doc;
  const textRef = useRef(text);
  textRef.current = text;
  const [edit, setEdit] = useState<{ block: number; caret: number; nonce: number } | null>(null);
  const editRef = useRef(edit);
  editRef.current = edit;
  const [sug, setSug] = useState<Suggest | null>(null);
  const sugRef = useRef(sug);
  sugRef.current = sug;
  const [clipPick, setClipPick] = useState<{ after: number } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const nonce = useRef(1);

  const commit = useCallback(
    (d: Doc, o?: { sel?: Sel; coalesce?: string }) => {
      onChange(serializeDoc(d), o);
    },
    [onChange],
  );
  const goEdit = useCallback((block: number, caret: number) => setEdit({ block, caret, nonce: nonce.current++ }), []);
  useEffect(() => {
    if (focusReq) goEdit(focusReq.block, focusReq.caret);
  }, [focusReq, goEdit]);

  // ---- structure edits
  const withBlocks = (f: (blocks: Block[]) => void, sel?: Sel) => {
    const d: Doc = { lead: docRef.current.lead, blocks: docRef.current.blocks.map((b) => ({ ...b })) };
    f(d.blocks);
    commit(d, { sel });
  };
  const insertAfter = (index: number, raws: { kind: Block["kind"]; raw: string }[], focus?: boolean) => {
    withBlocks((bs) => {
      const at = Math.min(index, bs.length - 1);
      const prev = bs[at];
      const oldGap = prev ? prev.gap : 1;
      if (prev) prev.gap = 1;
      const add = raws.map((r, i) => ({ kind: r.kind, raw: r.raw, gap: i === raws.length - 1 ? oldGap : 1 }));
      bs.splice(at + 1, 0, ...add);
    });
    if (focus) goEdit(index + raws.length, 0);
  };
  const removeBlock = (i: number) => {
    withBlocks((bs) => {
      if (bs.length === 1) bs[0] = { kind: "text", raw: "", gap: bs[0].gap };
      else {
        const [gone] = bs.splice(i, 1);
        if (i === bs.length && bs.length) bs[bs.length - 1].gap = Math.max(bs[bs.length - 1].gap, gone.gap);
      }
    });
    setEdit(null);
  };
  const moveBlock = (i: number, dir2: -1 | 1) => {
    const j = i + dir2;
    if (j < 0 || j >= docRef.current.blocks.length) return;
    withBlocks((bs) => {
      const a = bs[i];
      const b = bs[j];
      const ga = a.gap;
      a.gap = b.gap;
      b.gap = ga;
      bs[i] = b;
      bs[j] = a;
    });
    if (editRef.current?.block === i) goEdit(j, editRef.current.caret);
  };
  const duplicateBlock = (i: number) => {
    const b = docRef.current.blocks[i];
    if (b) insertAfter(i, [{ kind: b.kind, raw: b.raw }]);
  };

  /** A paste (or typing) that left blank lines in a block splits it into blocks; the caret follows. */
  const splitRaw = (i: number, raw: string, caret: number) => {
    const parts = parseDoc(raw);
    const before = raw.slice(0, caret);
    const seps = before.split(BLANK_SPLIT);
    const bi = Math.max(0, Math.min(parts.blocks.length - 1, seps.length - 1));
    const ca = Math.max(0, Math.min(parts.blocks[bi]?.raw.length ?? 0, seps[seps.length - 1].length));
    withBlocks(
      (all) => {
        const old = all[i];
        const add = parts.blocks.map((b, k) => ({ ...b, gap: k === parts.blocks.length - 1 ? old.gap : Math.max(1, b.gap) }));
        all.splice(i, 1, ...add);
      },
      { block: i + bi, caret: ca },
    );
    goEdit(i + bi, ca);
  };
  /** The text of the block being typed in (one history step per pause). */
  const typeRaw = (i: number, raw: string, caret: number) => {
    const bs = docRef.current.blocks;
    if (!bs[i]) return;
    if (BLANK_LINE.test(raw) &&!/^ {0,3}(```|~~~)/.test(raw) && parseDoc(raw).blocks.length) return splitRaw(i, raw, caret);
    const d: Doc = { lead: docRef.current.lead, blocks: bs.map((b, k) => (k === i ? { ...b, raw } : b)) };
    onChange(serializeDoc(d), { sel: { block: i, caret }, coalesce: `b${i}` });
  };

  const leaveEmpty = () => {
    const e = editRef.current;
    if (!e) return;
    const b = docRef.current.blocks[e.block];
    if (b && b.kind === "text" && b.raw.trim() === "" && docRef.current.blocks.length > 1) removeBlock(e.block);
  };
  const go = (block: number, caret: number) => {
    const e = editRef.current;
    const bs = docRef.current.blocks;
    if (e && e.block !== block && bs[e.block]?.kind === "text" && bs[e.block].raw.trim() === "" && bs.length > 1) {
      // The empty block being left goes away; the target moves up by one when it was below.
      removeBlock(e.block);
      goEdit(block > e.block ? block - 1 : block, caret);
      return;
    }
    goEdit(block, caret);
  };

  // ---- wrapping and lines
  const replace = (ta: HTMLTextAreaElement, from: number, to: number, insert: string, caretAt: number) => {
    const v = ta.value.slice(0, from) + insert + ta.value.slice(to);
    typeRaw(Number(ta.dataset.noteBlock), v, caretAt);
    setEdit({ block: Number(ta.dataset.noteBlock), caret: caretAt, nonce: nonce.current++ });
  };
  const wrap = (ta: HTMLTextAreaElement, mark: string) => {
    const a = ta.selectionStart;
    const b = ta.selectionEnd;
    const sel = ta.value.slice(a, b);
    if (sel.startsWith(mark) && sel.endsWith(mark) && sel.length >= mark.length * 2) return replace(ta, a, b, sel.slice(mark.length, -mark.length), b - mark.length * 2);
    replace(ta, a, b, `${mark}${sel}${mark}`, sel ? b + mark.length * 2 : a + mark.length);
  };
  const link = (ta: HTMLTextAreaElement) => {
    const a = ta.selectionStart;
    const b = ta.selectionEnd;
    const sel = ta.value.slice(a, b);
    if (/^https?:\/\//i.test(sel)) return replace(ta, a, b, `[](${sel})`, a + 1);
    replace(ta, a, b, `[${sel}](url)`, sel ? b + 3 : a + 1);
  };

  // ---- the keyboard in a text block
  const onKey = (e: React.KeyboardEvent<HTMLTextAreaElement>, ta: HTMLTextAreaElement) => {
    const i = Number(ta.dataset.noteBlock);
    const bs = docRef.current.blocks;
    const v = ta.value;
    const a = ta.selectionStart;
    const b = ta.selectionEnd;
    const mod = e.ctrlKey || e.metaKey;
    const s = sugRef.current;
    if (s) {
      const items = suggestItems(s);
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setSug({ ...s, index: (s.index + (e.key === "ArrowDown" ? 1 : items.length - 1)) % Math.max(1, items.length) });
        return;
      }
      if ((e.key === "Enter" || e.key === "Tab") && items.length) {
        e.preventDefault();
        pickSuggest(s, items[Math.min(s.index, items.length - 1)], ta);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setSug(null);
        return;
      }
    }
    if (mod && !e.shiftKey && !e.altKey) {
      if (e.key === "z" || e.key === "Z") return (e.preventDefault(), onUndo());
      if (e.key === "y" || e.key === "Y") return (e.preventDefault(), onRedo());
      if (e.key === "b" || e.key === "B") return (e.preventDefault(), wrap(ta, "**"));
      if (e.key === "i" || e.key === "I") return (e.preventDefault(), wrap(ta, "*"));
      if (e.key === "e" || e.key === "E") return (e.preventDefault(), wrap(ta, "`"));
      if (e.key === "k" || e.key === "K") return (e.preventDefault(), link(ta));
      if (e.key === "Enter") {
        e.preventDefault();
        const ls = lineStart(v, a);
        const le = lineEnd(v, a);
        const line = v.slice(ls, le);
        replace(ta, ls, le, toggleTask(line) ?? makeTask(line), a);
        return;
      }
    }
    if (mod && e.shiftKey && (e.key === "z" || e.key === "Z")) return (e.preventDefault(), onRedo());
    if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      e.preventDefault();
      moveBlock(i, e.key === "ArrowUp" ? -1 : 1);
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      ta.blur();
      setEdit(null);
      return;
    }
    const inCode = /^ {0,3}(```|~~~)/.test(v);
    if (e.key === "Tab" && !inCode) {
      const ls = lineStart(v, a);
      const le = lineEnd(v, a);
      const l = listLine(v.slice(ls, le));
      if (l) {
        e.preventDefault();
        if (e.shiftKey) {
          const rm = v.slice(ls).startsWith("  ") ? 2 : v.slice(ls).startsWith("\t") ? 1 : 0;
          if (rm) replace(ta, ls, ls + rm, "", Math.max(ls, a - rm));
        } else replace(ta, ls, ls, "  ", a + 2);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey && !e.altKey && !mod && !e.nativeEvent.isComposing) {
      if (inCode) {
        // A code block: Enter is a line break until the closing fence.
        return;
      }
      const ls = lineStart(v, a);
      const le = lineEnd(v, a);
      const line = v.slice(ls, le);
      const l = listLine(line);
      const q = /^(\s*>\s?)(.*)$/.exec(line);
      if (l && a >= ls + l.prefix) {
        e.preventDefault();
        if (l.rest.trim() === "" && a === le) {
          // An empty item ends the list: it is removed and a new paragraph starts below.
          const before = v.slice(0, ls).replace(/\n$/, "");
          const rest = v.slice(le + 1);
          withBlocks(
            (all) => {
              const old = all[i];
              all[i] = { ...old, raw: before, gap: 1 };
              all.splice(i + 1, 0, { kind: "text", raw: rest, gap: old.gap });
              if (!before.trim()) all.splice(i, 1);
            },
            { block: i + 1, caret: 0 },
          );
          goEdit(before.trim() ? i + 1 : i, 0);
          return;
        }
        const np = nextPrefix(l);
        replace(ta, a, b, `\n${np}`, a + 1 + np.length);
        return;
      }
      if (q && a >= ls + q[1].length) {
        e.preventDefault();
        if (q[2].trim() === "" && a === le) return replace(ta, ls, le, "", ls);
        replace(ta, a, b, `\n${q[1]}`, a + 1 + q[1].length);
        return;
      }
      if (/^\s*\|/.test(line)) return; // a table row: plain line break
      // A paragraph or heading: the text after the caret becomes the next block.
      e.preventDefault();
      const head = v.slice(0, a).replace(/[ \t]+$/, "");
      const tail = v.slice(b).replace(/^[ \t]+/, "");
      withBlocks(
        (all) => {
          const old = all[i];
          all[i] = { ...old, raw: head, gap: 1 };
          all.splice(i + 1, 0, { kind: "text", raw: tail, gap: old.gap });
        },
        { block: i + 1, caret: 0 },
      );
      goEdit(i + 1, 0);
      return;
    }
    if (e.key === "Backspace" && a === 0 && b === 0 && !mod) {
      const prev = bs[i - 1];
      if (v === "" && bs.length > 1) {
        e.preventDefault();
        const endOfPrev = prev?.kind === "text" ? prev.raw.length : 0;
        removeBlock(i);
        if (prev?.kind === "text") goEdit(i - 1, endOfPrev);
        return;
      }
      if (prev && prev.kind === "text" && !/^ {0,3}(```|~~~)/.test(prev.raw) && !inCode) {
        e.preventDefault();
        const joined = `${prev.raw}\n${v}`;
        withBlocks(
          (all) => {
            all[i - 1] = { ...all[i - 1], raw: joined, gap: all[i].gap };
            all.splice(i, 1);
          },
          { block: i - 1, caret: prev.raw.length + 1 },
        );
        goEdit(i - 1, prev.raw.length + 1);
        return;
      }
    }
    if ((e.key === "ArrowUp" || e.key === "ArrowLeft") && a === b && !e.shiftKey && !mod) {
      const atTop = e.key === "ArrowUp" ? lineStart(v, a) === 0 : a === 0;
      if (atTop) {
        for (let k = i - 1; k >= 0; k--)
          if (bs[k].kind === "text") {
            e.preventDefault();
            goEdit(k, e.key === "ArrowUp" ? Math.min(bs[k].raw.length, bs[k].raw.length) : bs[k].raw.length);
            return;
          }
      }
    }
    if ((e.key === "ArrowDown" || e.key === "ArrowRight") && a === b && !e.shiftKey && !mod) {
      const atEnd = e.key === "ArrowDown" ? lineEnd(v, a) === v.length : a === v.length;
      if (atEnd) {
        for (let k = i + 1; k < bs.length; k++)
          if (bs[k].kind === "text") {
            e.preventDefault();
            goEdit(k, 0);
            return;
          }
      }
    }
  };

  // ---- suggestions: "/" blocks and "[[" notes
  const suggestItems = (s: Suggest): { key: string; label: string; hint: string; cmd?: Cmd; note?: string }[] => {
    const q = s.query.toLowerCase();
    if (s.kind === "slash") {
      return COMMANDS.filter((c) => !q || c.label.toLowerCase().includes(q) || c.words.includes(q)).map((c) => ({ key: c.id, label: c.label, hint: c.hint, cmd: c }));
    }
    const l = notes.filter((n) => !q || n.name.toLowerCase().includes(q) || n.title.toLowerCase().includes(q)).slice(0, 8);
    const out: { key: string; label: string; hint: string; note?: string }[] = l.map((n) => ({ key: n.id, label: n.name, hint: n.folder, note: n.name }));
    if (q && !notes.some((n) => n.name.toLowerCase() === q)) out.push({ key: "__new", label: `Create "${s.query}"`, hint: "new note", note: s.query });
    return out;
  };
  const checkSuggest = (ta: HTMLTextAreaElement) => {
    const a = ta.selectionStart;
    if (a !== ta.selectionEnd) return setSug(null);
    const upto = ta.value.slice(lineStart(ta.value, a), a);
    const block = Number(ta.dataset.noteBlock);
    const w = /\[\[([^\]\n]*)$/.exec(upto);
    const sl = /(^|\s)\/([\w ]{0,20})$/.exec(upto);
    const make = (kind: "slash" | "wiki", from: number, query: string): Suggest => {
      const xy = caretXY(ta, from);
      return { kind, from, query, index: 0, x: xy.x, y: xy.y + xy.h + 2, block };
    };
    if (w) return setSug((p) => (p && p.kind === "wiki" && p.from === a - w[1].length - 2 ? { ...p, query: w[1] } : make("wiki", a - w[1].length - 2, w[1])));
    if (sl && !/^\s*\|/.test(upto)) {
      const from = a - sl[2].length - 1;
      return setSug((p) => (p && p.kind === "slash" && p.from === from ? { ...p, query: sl[2] } : make("slash", from, sl[2])));
    }
    setSug(null);
  };
  const pickSuggest = async (s: Suggest, it: { cmd?: Cmd; note?: string; key: string }, ta?: HTMLTextAreaElement | null) => {
    const el = ta ?? (rootRef.current?.querySelector(`textarea[data-note-block="${s.block}"]`) as HTMLTextAreaElement | null);
    setSug(null);
    if (!el) return;
    const caret = el.selectionStart;
    if (s.kind === "wiki") {
      const name = it.note ?? "";
      if (it.key === "__new") void notesApi.create("", name, `# ${name}\n\n`).then(() => host.toast("ok", `Made the note "${name}"`)).catch((e) => host.toast("err", "Could not make the note", String(e)));
      replace(el, s.from, caret, `[[${name}]]`, s.from + name.length + 4);
      return;
    }
    const c = it.cmd!;
    if (c.insert) {
      const bar = c.insert.indexOf("|");
      const body = c.insert.replace("|", "");
      return replace(el, s.from, caret, body, s.from + (bar < 0 ? body.length : bar));
    }
    // A card: the text of this block before the "/" stays; the card goes below it.
    const rest = el.value.slice(0, s.from).replace(/[ \t]+$/, "");
    const after = el.value.slice(caret);
    const i = s.block;
    const addCard = (raw: string) => {
      withBlocks((all) => {
        const old = all[i];
        const keepText = rest.trim() !== "" || after.trim() !== "";
        const items: Block[] = [];
        if (rest.trim() !== "") items.push({ kind: "text", raw: rest, gap: 1 });
        items.push({ kind: c.card!, raw, gap: 1 });
        if (after.trim() !== "") items.push({ kind: "text", raw: after, gap: 1 });
        else items.push({ kind: "text", raw: "", gap: old.gap });
        void keepText;
        all.splice(i, 1, ...items);
      });
    };
    if (c.card === "clip") {
      setClipPick({ after: i });
      // Remove the "/word" now; the card is added when a clip is chosen.
      replace(el, s.from, caret, "", s.from);
      return;
    }
    if (!isTauri()) {
      host.toast("info", "Browser preview", "Picking files works in the installed app.");
      return;
    }
    try {
      const picked = await openDialog({ directory: c.card === "folder", multiple: false, title: c.card === "folder" ? "Pick a folder to show in this note" : "Pick a file for this note" });
      if (typeof picked === "string" && picked) addCard(cardForPath(picked, c.card === "folder", host.clips));
    } catch (e) {
      host.toast("err", "Could not pick", String(e));
    }
  };

  // ---- paste and drop
  const asset = async (file: File): Promise<string | null> => {
    const buf = new Uint8Array(await file.arrayBuffer());
    let bin = "";
    for (let k = 0; k < buf.length; k += 0x8000) bin += String.fromCharCode(...buf.subarray(k, k + 0x8000));
    try {
      return await notesApi.asset(noteId, file.name || "image.png", btoa(bin));
    } catch (e) {
      host.toast("err", "Could not keep the picture", String(e));
      return null;
    }
  };
  const addPaths = (paths: { path: string; dir: boolean }[], after: number) => {
    if (!paths.length) return;
    insertAfter(
      after,
      paths.map((p) => {
        const raw = cardForPath(p.path, p.dir, host.clips);
        return { kind: (/^```ls(\w+)/.exec(raw)?.[1] ?? "file") as CardKind, raw };
      }),
    );
  };
  const onPaste = async (e: React.ClipboardEvent<HTMLElement>) => {
    const dt = e.clipboardData;
    const img = Array.from(dt.items).find((x) => x.kind === "file" && x.type.startsWith("image/"));
    const ta = (e.target as HTMLElement).closest("textarea") as HTMLTextAreaElement | null;
    const i = ta ? Number(ta.dataset.noteBlock) : docRef.current.blocks.length - 1;
    if (img) {
      e.preventDefault();
      const f = img.getAsFile();
      const rel = f ? await asset(f) : null;
      if (rel) {
        if (ta) replace(ta, ta.selectionStart, ta.selectionEnd, `![](${rel})`, ta.selectionStart + rel.length + 5);
        else insertAfter(i, [{ kind: "text", raw: `![](${rel})` }]);
      }
      return;
    }
    const plain = dt.getData("text/plain");
    if (!plain && dt.files.length) {
      // Files copied in Explorer: the window gets no paths; the clipboard has them.
      e.preventDefault();
      const c = await fs.clipboardFiles().catch(() => ({ paths: [] as string[], cut: false }));
      addPaths(c.paths.map((p) => ({ path: p, dir: !/\.[a-z0-9]{1,6}$/i.test(p) })), i);
      return;
    }
    // A link pasted over selected text makes a link.
    if (ta && /^https?:\/\/\S+$/i.test(plain.trim()) && ta.selectionStart !== ta.selectionEnd) {
      e.preventDefault();
      const sel = ta.value.slice(ta.selectionStart, ta.selectionEnd);
      replace(ta, ta.selectionStart, ta.selectionEnd, `[${sel}](${plain.trim()})`, ta.selectionStart + sel.length + plain.trim().length + 4);
    }
  };
  const onDrop = async (e: React.DragEvent) => {
    if (readOnly) return;
    const dt = e.dataTransfer;
    const hit = (e.target as HTMLElement).closest("[data-bi]") as HTMLElement | null;
    const after = hit ? Number(hit.dataset.bi) : docRef.current.blocks.length - 1;
    if (dt.files.length) {
      e.preventDefault();
      const imgs = Array.from(dt.files).filter((f) => f.type.startsWith("image/") && !(f as File & { path?: string }).path);
      const paths = await droppedPaths(dt).catch(() => []);
      if (paths.length) return addPaths(paths, after);
      for (const f of imgs) {
        const rel = await asset(f);
        if (rel) insertAfter(after, [{ kind: "text", raw: `![](${rel})` }]);
      }
      if (!paths.length && !imgs.length) host.toast("info", "Could not read where that file is", "Drag it from Files or Explorer, or use / then File card.");
      return;
    }
    const url = dt.getData("text/uri-list") || dt.getData("text/plain");
    if (/^https?:\/\/\S+$/i.test(url.trim())) {
      e.preventDefault();
      insertAfter(after, [{ kind: "text", raw: `[${url.trim().replace(/^https?:\/\/(www\.)?/, "").split(/[/?#]/)[0]}](${url.trim()})` }]);
    }
  };

  // ---- render context
  const names = useMemo(() => new Set(notes.map((n) => n.name.toLowerCase())), [notes]);
  const ctxRef = useRef({ names, dir, host, onOpenNote, onTag, notes });
  ctxRef.current = { names, dir, host, onOpenNote, onTag, notes };
  const ctx = useMemo<RenderCtx>(
    () => ({
      image: (rel) => (ctxRef.current.dir ? assetUrl(`${ctxRef.current.dir}\\${rel.replace(/\//g, "\\")}`) : ""),
      onStamp: (sec) => {
        // The clip card above (else the first one) plays from that time.
        const e = editRef.current;
        const bs = docRef.current.blocks;
        const from = e ? e.block : bs.length - 1;
        let target: Block | undefined;
        for (let k = Math.min(from, bs.length - 1); k >= 0 && !target; k--) if (bs[k].kind === "clip") target = bs[k];
        target ??= bs.find((b) => b.kind === "clip");
        const p = target ? cardFields(target.raw).path : "";
        if (!p) return ctxRef.current.host.toast("info", "No clip to play", "Put a clip card above this time (type / then Clip card).");
        ctxRef.current.host.openViewer(p, { at: sec });
      },
      onLink: (url) => {
        if (/^https?:|^mailto:/i.test(url)) void notesApi.openUrl(url).catch((e) => ctxRef.current.host.toast("err", "Could not open the link", String(e)));
        else if (/^[a-z]:\\/i.test(url)) ctxRef.current.host.openAddress(url);
        else ctxRef.current.host.toast("info", "That link goes nowhere", url);
      },
      onWiki: (name, newTab) => ctxRef.current.onOpenNote(name, newTab),
      onTag: (t) => ctxRef.current.onTag(t),
      wikiExists: (n) => ctxRef.current.names.has(n.toLowerCase()),
    }),
    [],
  );

  const toggleLine = useCallback(
    (bi: number, line: number) => {
      const bs = docRef.current.blocks;
      const b = bs[bi];
      if (!b) return;
      const ls = b.raw.split("\n");
      const t = toggleTask(ls[line] ?? "");
      if (t === null) return;
      ls[line] = t;
      onChange(serializeDoc({ lead: docRef.current.lead, blocks: bs.map((x, k) => (k === bi ? { ...x, raw: ls.join("\n") } : x)) }));
    },
    [onChange],
  );

  const focusEnd = () => {
    const bs = docRef.current.blocks;
    const last = bs[bs.length - 1];
    if (last && last.kind === "text") goEdit(bs.length - 1, last.raw.length);
    else insertAfter(bs.length - 1, [{ kind: "text", raw: "" }], true);
  };
  useImperativeHandle(handle, () => ({
    focusBlock: (block, caret = 0) => goEdit(block, caret),
    scrollToBlock: (block) => {
      const el = rootRef.current?.querySelector(`[data-bi="${block}"]`);
      el?.scrollIntoView({ block: "start", behavior: "smooth" });
    },
    focusEnd,
    insertRaws: (raws, after) => {
      const bs = docRef.current.blocks;
      insertAfter(after ?? bs.length - 1, raws.map((r) => ({ kind: (/^```ls(\w+)/.exec(r)?.[1] ?? "text") as Block["kind"], raw: r })));
    },
  }));

  // An empty note opens with the caret in it.
  useEffect(() => {
    if (!readOnly && text === "" && !editRef.current) goEdit(0, 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [noteId]);

  const blocks = doc.blocks.length ? doc.blocks : [{ kind: "text" as const, raw: "", gap: 0 }];
  // A big note never holds the window: the first blocks show at once, the
  // rest join a slice per task (the window stays answerable between slices).
  const [mounted, setMounted] = useState(FIRST_BLOCKS);
  useEffect(() => setMounted(FIRST_BLOCKS), [noteId]);
  useEffect(() => {
    if (mounted >= blocks.length) return;
    const id = window.setTimeout(() => setMounted((n) => n + MORE_BLOCKS), 0);
    return () => window.clearTimeout(id);
  }, [mounted, blocks.length]);
  const upTo = Math.max(mounted, (edit?.block ?? -1) + 1);
  // One pair of callbacks per block index for the whole life of the editor: a drawn block
  // (RenderBlock is memo) is not drawn again when another block changes or more blocks join.
  const rowLive = useRef({ toggleLine: (_i: number, _l: number) => undefined as void, go: (_i: number, _c: number) => undefined as void, readOnly: false });
  rowLive.current = { toggleLine, go, readOnly: !!readOnly };
  const rowCache = useRef(new Map<number, { toggle: (line: number) => void; edit: (caret: number) => void }>());
  const rowCalls = (i: number) => {
    let c = rowCache.current.get(i);
    if (!c) {
      c = { toggle: (line) => rowLive.current.toggleLine(i, line), edit: (caret) => void (!rowLive.current.readOnly && rowLive.current.go(i, caret)) };
      rowCache.current.set(i, c);
    }
    return c;
  };
  // The note's "# Title" line is the page title already: hidden when it leads (a banner picture may come first).
  const titleAt = useMemo(() => {
    const want = props.titleName ? `# ${props.titleName}`.toLowerCase() : "";
    if (!want) return -1;
    for (let i = 0; i < Math.min(blocks.length, 3); i++) {
      const r = blocks[i].raw.trim();
      if (blocks[i].kind === "text" && r.toLowerCase() === want) return i;
      if (!(blocks[i].kind === "text" && /^!\[[^\]]*\]\([^)]*\)$/.test(r))) return -1;
    }
    return -1;
  }, [blocks, props.titleName]);
  const blockMenu =(e: React.MouseEvent, i: number) => {
    e.preventDefault();
    e.stopPropagation();
    const b = blocks[i];
    popMenu(e.clientX, e.clientY, [
      { label: "Duplicate", run: () => duplicateBlock(i) },
      { label: "Move up", run: () => moveBlock(i, -1), off: i === 0, key: keyHint("notes", "w-move") },
      { label: "Move down", run: () => moveBlock(i, 1), off: i >= blocks.length - 1, key: keyHint("notes", "w-move").replace(/Up$/, "Down") },
      { label: b.kind === "text" ? "Delete block" : "Remove card", run: () => removeBlock(i), danger: true },
    ]);
  };

  return (
    <div
      ref={rootRef}
      className="note-editor relative mx-auto w-full max-w-[760px] px-6 pb-24 pt-2 text-[14.5px] leading-[1.6] text-ink"
      onPaste={(e) => void onPaste(e)}
      onDragOver={(e) => {
        if (readOnly) return;
        if (e.dataTransfer.types.includes("Files") || e.dataTransfer.types.includes("text/uri-list")) e.preventDefault();
      }}
      onDrop={(e) => void onDrop(e)}
      onKeyDown={(e) => {
        const mod = e.ctrlKey || e.metaKey;
        if (mod && !e.shiftKey && (e.key === "z" || e.key === "Z") && !isTextField(e.target)) (e.preventDefault(), onUndo());
        if (mod && (e.key === "y" || e.key === "Y") && !isTextField(e.target)) (e.preventDefault(), onRedo());
      }}
    >
      {upTo < blocks.length && <div className="sr-only" aria-live="polite">Showing the first {upTo} of {blocks.length} blocks…</div>}
      {blocks.slice(0, upTo).map((b, i) => {
        const editing = edit?.block === i && b.kind === "text" && !readOnly;
        if (i === titleAt && !editing) return null;
        return (
          <div key={i} data-bi={i} className="group/block relative" style={{ marginBottom: b.gap > 1 ? `${Math.min(b.gap, 4) * 0.5}rem` : "0.35rem" }}>
            {!readOnly && (
              <button
                type="button"
                tabIndex={-1}
                aria-label="Block options"
                title="Block options (right-click the block too)"
                onClick={(e) => blockMenu(e, i)}
                className="absolute -left-6 top-[3px] flex h-5 w-5 items-center justify-center rounded text-ink-5 opacity-0 hover:bg-surface-4 hover:text-ink-2 group-hover/block:opacity-100"
              >
                <svg viewBox="0 0 12 16" className="h-3.5 w-3" fill="currentColor"><circle cx="3.5" cy="4" r="1.2" /><circle cx="8.5" cy="4" r="1.2" /><circle cx="3.5" cy="8" r="1.2" /><circle cx="8.5" cy="8" r="1.2" /><circle cx="3.5" cy="12" r="1.2" /><circle cx="8.5" cy="12" r="1.2" /></svg>
              </button>
            )}
            {b.kind === "text" ? (
              editing ? (
                <div className="rounded-sm border-l-2 border-accent/60 pl-2 -ml-2.5">
                  <BlockEdit
                    raw={b.raw}
                    block={i}
                    first={blocks.length === 1 && b.raw === ""}
                    autoFocus={edit ? { caret: edit.caret, nonce: edit.nonce } : null}
                    onRaw={(v, c) => typeRaw(i, v, c)}
                    onKey={onKey}
                    onBlurOut={() => {
                      window.setTimeout(() => {
                        const a = document.activeElement as HTMLElement | null;
                        if (a && rootRef.current?.contains(a) && (isTextField(a) || a.closest("[data-note-suggest]"))) return;
                        leaveEmpty();
                        setSug(null);
                        setEdit((cur) => (cur && cur.block === i ? null : cur));
                      }, 0);
                    }}
                    onPaste={(e) => void onPaste(e)}
                    onSuggestCheck={checkSuggest}
                    readOnly={readOnly}
                  />
                </div>
              ) : b.raw === "" ? (
                <div className="min-h-[1.6em] cursor-text" onClick={() => !readOnly && go(i, 0)} aria-hidden="true" />
              ) : (
                <RenderBlock raw={b.raw} ctx={ctx} onToggle={rowCalls(i).toggle} onEdit={rowCalls(i).edit} />
              )
            ) : (
              <div onContextMenu={(e) => blockMenu(e, i)}>
                {b.kind === "clip" && (
                  <ClipCard
                    kind="clip"
                    raw={b.raw}
                    noteName={noteId}
                    onRaw={(r) => b.raw !== r && cardUpdate(i, r)}
                    onRemove={() => removeBlock(i)}
                  />
                )}
                {b.kind === "file" && <FileCard kind="file" raw={b.raw} noteName={noteId} onRaw={(r) => b.raw !== r && cardUpdate(i, r)} onRemove={() => removeBlock(i)} />}
                {b.kind === "folder" && (
                  <FolderBlock
                    kind="folder"
                    raw={b.raw}
                    noteName={noteId}
                    onRaw={(r) => b.raw !== r && cardUpdate(i, r)}
                    onRemove={() => removeBlock(i)}
                    seen={sidecar.seen?.[cardFields(b.raw).path ?? ""]}
                    onSeen={(ts) => {
                      const p = cardFields(b.raw).path ?? "";
                      if (p && (sidecar.seen?.[p] ?? 0) < ts - 60_000) onSidecar({ ...sidecar, seen: { ...(sidecar.seen ?? {}), [p]: ts } });
                    }}
                  />
                )}
              </div>
            )}
          </div>
        );
      })}
      {!readOnly && (
        <div className="min-h-[30vh] cursor-text" onClick={focusEnd} aria-hidden="true" />
      )}
      {sug && (
        <Portal>
<div
          data-note-suggest
          role="listbox"
          aria-label={sug.kind === "slash" ? "Insert a block" : "Link a note"}
          className="fixed z-[1000] max-h-[260px] w-[260px] overflow-y-auto rounded-lg border border-pop-line bg-pop py-1 text-[12.5px] shadow-xl"
          style={{ left: Math.min(sug.x, window.innerWidth - 270), top: Math.min(sug.y, window.innerHeight - 270) }}
          onMouseDown={(e) => e.preventDefault()}
        >
          {suggestItems(sug).length === 0 ? (
            <div className="px-3 py-1.5 text-ink-4">{sug.kind === "slash" ? "Nothing matches" : "No note by that name yet"}</div>
          ) : (
            suggestItems(sug).map((it, k) => (
              <button key={it.key} type="button" role="option" aria-selected={k === sug.index} onClick={() => void pickSuggest(sug, it)} onMouseEnter={() => setSug({ ...sug, index: k })} className={cn("flex w-full items-center justify-between gap-2 px-3 py-1 text-left", k === sug.index ? "bg-pop-hover" : "")}>
                <span className="truncate text-ink">{it.label}</span>
                <span className="shrink-0 font-mono text-[10.5px] text-ink-4">{it.hint}</span>
              </button>
            ))
          )}
        </div>
</Portal>
      )}
      {clipPick && (
        <ClipPicker
          clips={host.clips}
          onClose={() => setClipPick(null)}
          onPick={(c) => {
            const raw = cardRaw("clip", { path: c.path, title: c.title, len: c.duration_seconds.toFixed(1), size: c.size_bytes, made: c.created_unix_ms });
            const at = clipPick.after;
            setClipPick(null);
            insertAfter(at, [{ kind: "clip", raw }]);
          }}
        />
      )}
    </div>
  );

  function cardUpdate(i: number, raw: string) {
    const bs = docRef.current.blocks;
    if (!bs[i]) return;
    onChange(serializeDoc({ lead: docRef.current.lead, blocks: bs.map((b, k) => (k === i ? { ...b, raw } : b)) }), { coalesce: `card${i}` });
  }
});

export default memo(NoteEditor);

export { headings };
