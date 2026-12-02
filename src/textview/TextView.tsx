/**
 * The text tab: a plain-text or code file opened inside Lastshot (the open
 * router sends .txt .log .json .csv .ini .xml .yaml .srt and code here).
 * View, edit and save in place; monospace, line numbers, word wrap, find
 * (Ctrl+F). A big file opens read-only and fast (only its start is read).
 * Nothing here ever runs a file: a script is shown as text.
 *
 * Keys (textKeys.ts, rebindable): save, find, next / previous match, word wrap;
 * Tab inserts a tab (Shift+Tab leaves the box).
 * The file is checked every few seconds while the tab is on screen: with no
 * edits of yours it reloads (a log keeps up); with edits you choose.
 * Unsaved words are also kept in a draft, so a crash loses nothing.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { cn } from "../utils/cn";
import { Banner } from "../components/Popup";
import { withKeys } from "../lib/shortcuts";
import { useShortcuts } from "../lib/useShortcuts";
import { TEXT_SCOPE } from "./textKeys";
import { errText } from "../lib/errors";
import { textApi, type TextFile } from "./api";
import { WRAP_NUMBERS_MAX, findAll, gutterText, lineCol, lineCount, stepMatch } from "./textLogic";

export interface TextViewProps {
  path: string;
  active: boolean;
  onReveal: (path: string) => void;
  /** Windows' default app. */
  onOpenDefault: (path: string) => void;
}

const LINE = 20;
const PAD = 12;
const DRAFT = (p: string) => `lastshot.text.draft:${p.toLowerCase()}`;
const PREF = (k: string, d: boolean) => {
  try {
    const v = localStorage.getItem(`lastshot.text.${k}`);
    return v === null ? d : v === "1";
  } catch {
    return d;
  }
};
const setPref = (k: string, v: boolean) => {
  try {
    localStorage.setItem(`lastshot.text.${k}`, v ? "1" : "0");
  } catch {
    /* no storage */
  }
};
const baseName = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? p;
const mb = (n: number) => (n >= 1024 * 1024 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);

const Btn = ({ children, onClick, title, on, disabled, testid }: { children: React.ReactNode; onClick: () => void; title: string; on?: boolean; disabled?: boolean; testid?: string }) => (
  <button
    type="button"
    onMouseDown={(e) => e.preventDefault()}
    onClick={onClick}
    title={title}
    aria-label={title}
    aria-pressed={on}
    disabled={disabled}
    data-testid={testid}
    className={cn("flex h-7 items-center gap-1 rounded-md px-2 text-[12px] font-medium disabled:opacity-35", on ? "bg-accent-wash text-accent-fg" : "text-ink-3 hover:bg-surface-4")}
  >
    {children}
  </button>
);

export default function TextView({ path, active, onReveal, onOpenDefault }: TextViewProps) {
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [error, setError] = useState("");
  const [info, setInfo] = useState<TextFile | null>(null);
  const [text, setText] = useState("");
  const [save, setSave] = useState<"saved" | "saving" | "error">("saved");
  const [saveError, setSaveError] = useState("");
  const [conflict, setConflict] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const [wrap, setWrap] = useState(() => PREF("wrap", false));
  const [numbers, setNumbers] = useState(() => PREF("numbers", true));
  const [findOpen, setFindOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [matchCase, setMatchCase] = useState(false);
  const [cur, setCur] = useState(-1);
  const [caret, setCaret] = useState({ line: 1, col: 1 });
  const [rows, setRows] = useState<number[] | undefined>(undefined);
  const [widthTick, setWidthTick] = useState(0);

  const taRef = useRef<HTMLTextAreaElement>(null);
  const gutRef = useRef<HTMLPreElement>(null);
  const findRef = useRef<HTMLInputElement>(null);
  const mirrorRef = useRef<HTMLDivElement>(null);
  const baseRef = useRef(0);
  const savedRef = useRef("");
  const textRef = useRef("");
  const infoRef = useRef<TextFile | null>(null);
  const savingRef = useRef(false);
  textRef.current = text;
  infoRef.current = info;

  const readonly = !!info?.readonly;
  const dirty = status === "ready" && text !== savedRef.current;

  // ------------------------------------------------------------ load
  const load = useCallback(
    async (keepScroll = false) => {
      const top = taRef.current?.scrollTop ?? 0;
      try {
        const f = await textApi.read(path);
        baseRef.current = f.modifiedMs;
        savedRef.current = f.text;
        setInfo(f);
        setText(f.text);
        setStatus("ready");
        setError("");
        setSave("saved");
        setConflict(false);
        if (keepScroll) requestAnimationFrame(() => taRef.current && (taRef.current.scrollTop = top));
        // Words kept from a crash: offered back when the file is still as it was.
        try {
          const raw = localStorage.getItem(DRAFT(path));
          const d = raw ? (JSON.parse(raw) as { text: string; base: number }) : null;
          if (d && !f.readonly && d.base === f.modifiedMs && d.text !== f.text) setDraft(d.text);
          else if (d) localStorage.removeItem(DRAFT(path));
        } catch {
          /* no storage */
        }
      } catch (e) {
        setError(errText(e));
        setStatus("error");
      }
    },
    [path],
  );
  useEffect(() => {
    setStatus("loading");
    setDraft(null);
    setFindOpen(false);
    void load();
  }, [load]);

  // ------------------------------------------------------------ save
  const doSave = useCallback(
    async (force = false) => {
      const f = infoRef.current;
      if (!f || f.readonly || savingRef.current) return;
      const t = textRef.current;
      if (t === savedRef.current && !force) return;
      savingRef.current = true;
      setSave("saving");
      try {
        const ms = await textApi.write(path, t, baseRef.current || undefined, f.crlf, f.bom, force);
        baseRef.current = ms;
        savedRef.current = t;
        setSave("saved");
        setSaveError("");
        setConflict(false);
        try {
          localStorage.removeItem(DRAFT(path));
        } catch {
          /* no storage */
        }
        // Edits typed while it saved are still unsaved (the status says so).
      } catch (e) {
        const msg = errText(e);
        if (/CHANGED/.test(msg)) {
          setConflict(true);
          setSave("saved");
        } else {
          setSaveError(msg);
          setSave("error");
        }
      } finally {
        savingRef.current = false;
      }
    },
    [path],
  );

  // A draft copy while there are unsaved words.
  useEffect(() => {
    if (status !== "ready" || readonly) return;
    const t = window.setTimeout(() => {
      try {
        if (text !== savedRef.current) localStorage.setItem(DRAFT(path), JSON.stringify({ text, base: baseRef.current }));
        else localStorage.removeItem(DRAFT(path));
      } catch {
        /* the save is the only copy */
      }
    }, 800);
    return () => window.clearTimeout(t);
  }, [text, status, readonly, path]);

  // ------------------------------------------------------------ the file changed outside
  useEffect(() => {
    if (!active || status !== "ready") return;
    const t = window.setInterval(() => {
      if (document.visibilityState !== "visible" || savingRef.current) return;
      void textApi
        .statTime(path)
        .then((ms) => {
          if (ms === baseRef.current) return;
          if (textRef.current === savedRef.current) void load(true);
          else setConflict(true);
        })
        .catch(() => undefined);
    }, 3000);
    return () => window.clearInterval(t);
  }, [active, status, path, load]);

  // ------------------------------------------------------------ lines, numbers, wrap
  const lines = useMemo(() => lineCount(text), [text]);
  const numbersOn = numbers && (!wrap || lines <= WRAP_NUMBERS_MAX);
  // With wrapping on, every line's height is measured in a mirror box of the same width and fonts.
  useLayoutEffect(() => {
    if (!wrap || !numbersOn || status !== "ready") {
      setRows(undefined);
      return;
    }
    const ta = taRef.current;
    const m = mirrorRef.current;
    if (!ta || !m) return;
    const timer = window.setTimeout(() => {
      m.style.width = `${ta.clientWidth - PAD * 2}px`;
      const parts = textRef.current.split("\n");
      m.textContent = "";
      const frag = document.createDocumentFragment();
      for (const p of parts) {
        const d = document.createElement("div");
        d.textContent = p === "" ? "​" : p;
        frag.appendChild(d);
      }
      m.appendChild(frag);
      const kids = m.children;
      const out: number[] = new Array(kids.length);
      for (let i = 0; i < kids.length; i++) out[i] = Math.max(1, Math.round((kids[i] as HTMLElement).offsetHeight / LINE));
      m.textContent = "";
      setRows(out);
    }, 200);
    return () => window.clearTimeout(timer);
  }, [text, wrap, numbersOn, status, widthTick]);
  useEffect(() => {
    const ta = taRef.current;
    if (!ta || !wrap || !numbersOn) return;
    const ro = new ResizeObserver(() => setWidthTick((n) => n + 1));
    ro.observe(ta);
    return () => ro.disconnect();
  }, [wrap, numbersOn, status]);
  const gutter = useMemo(() => (numbersOn ? gutterText(lines, wrap ? rows : undefined) : ""), [numbersOn, lines, wrap, rows]);
  const syncGutter = () => {
    if (gutRef.current && taRef.current) gutRef.current.scrollTop = taRef.current.scrollTop;
  };
  useLayoutEffect(syncGutter, [gutter]);

  const updateCaret = () => {
    const ta = taRef.current;
    if (ta) setCaret(lineCol(textRef.current, ta.selectionStart));
  };

  // ------------------------------------------------------------ find
  const matches = useMemo(() => (findOpen ? findAll(text, query, matchCase) : []), [findOpen, text, query, matchCase]);
  useEffect(() => setCur(-1), [query, matchCase]);
  const reveal = (a: number) => {
    const ta = taRef.current;
    if (!ta) return;
    const { line } = lineCol(textRef.current, a);
    let row = line - 1;
    if (wrap && rows) row = rows.slice(0, line - 1).reduce((s, r) => s + r, 0);
    ta.scrollTop = Math.max(0, row * LINE - ta.clientHeight / 2);
    syncGutter();
  };
  const go = (dir: 1 | -1) => {
    const ta = taRef.current;
    if (!ta || !matches.length) return;
    const i = stepMatch(matches, dir === 1 ? ta.selectionEnd : ta.selectionStart, dir, cur >= 0 && matches[cur] === ta.selectionStart && ta.selectionEnd - ta.selectionStart === query.length ? cur : -1);
    if (i < 0) return;
    setCur(i);
    ta.focus();
    ta.setSelectionRange(matches[i], matches[i] + query.length);
    reveal(matches[i]);
    updateCaret();
  };
  const openFind = () => {
    const ta = taRef.current;
    if (ta && ta.selectionEnd > ta.selectionStart && ta.selectionEnd - ta.selectionStart < 200) {
      const sel = textRef.current.slice(ta.selectionStart, ta.selectionEnd);
      if (!sel.includes("\n")) setQuery(sel);
    }
    setFindOpen(true);
    window.setTimeout(() => findRef.current?.select(), 0);
  };
  const closeFind = () => {
    setFindOpen(false);
    taRef.current?.focus();
  };

  // ------------------------------------------------------------ keys
  const toggleWrap = () => {
    setWrap((w) => {
      setPref("wrap", !w);
      return !w;
    });
  };
  const toggleNumbers = () => {
    setNumbers((n) => {
      setPref("numbers", !n);
      return !n;
    });
  };
  useShortcuts(
    TEXT_SCOPE,
    [
      { id: "save", keys: "Ctrl+S", label: "Save the file", run: () => void doSave(), inText: true },
      { id: "find", keys: "Ctrl+F", label: "Find in this file", run: openFind, when: () => status === "ready", inText: true },
      { id: "find-next", keys: "F3", label: "Next match", run: () => go(1), when: () => findOpen, inText: true },
      { id: "find-prev", keys: "Shift+F3", label: "Previous match", run: () => go(-1), when: () => findOpen, inText: true },
      { id: "wrap", keys: "Alt+Z", label: "Word wrap on or off", run: toggleWrap, inText: true },
    ],
    active,
  );
  const onTextKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Tab" && !e.shiftKey && !e.ctrlKey && !e.altKey && !readonly) {
      e.preventDefault();
      // Keeps the box's own undo history (setRangeText would not).
      document.execCommand("insertText", false, "\t");
    }
  };

  // ------------------------------------------------------------ pieces
  const name = baseName(path);
  const statusText = readonly ? "Read-only" : save === "saving" ? "Saving..." : save === "error" ? "Not saved" : dirty ? "Unsaved" : "Saved";
  const banner = (tone: "warn" | "info", children: React.ReactNode, testid?: string) => (
    <div role="status" data-testid={testid} className={cn("mx-3 mb-1.5 mt-1.5 flex flex-wrap items-center gap-2 rounded-lg border px-3 py-1.5 text-[12.5px]", tone === "warn" ? "border-amber-300 bg-amber-50 text-amber-900" : "border-line-2 bg-surface-2 text-ink-2")}>{children}</div>
  );
  const bbtn = (label: string, run: () => void, primary = false) => (
    <button type="button" onClick={run} className={cn("h-6 rounded-md px-2 text-[12px] font-semibold", primary ? "bg-accent text-white hover:bg-accent-hover" : "border border-line-2 bg-surface text-ink-2 hover:bg-surface-4")}>
      {label}
    </button>
  );

  if (status === "loading") return <div className="flex h-full items-center justify-center text-[12.5px] text-ink-4" data-testid="text-loading">Opening {name}...</div>;
  if (status === "error")
    return (
      <div className="mx-auto flex h-full max-w-[560px] flex-col items-center justify-center gap-3 px-6 text-center" data-testid="text-error">
        <div className="text-[13px] font-semibold text-ink-2">Could not open {name} here</div>
        <div className="text-[12px] text-ink-3 [overflow-wrap:anywhere]">{error}</div>
        <div className="flex gap-2">
          {bbtn("Open with Windows app", () => onOpenDefault(path), true)}
          {bbtn("Show in folder", () => onReveal(path))}
          {bbtn("Try again", () => (setStatus("loading"), void load()))}
        </div>
      </div>
    );

  const font = { fontFamily: "ui-monospace, 'Cascadia Mono', Consolas, 'Courier New', monospace", fontSize: 13, lineHeight: `${LINE}px` } as const;
  const digits = String(Math.max(lines, 9)).length;
  return (
    <div className="flex h-full min-h-0 flex-col bg-surface" data-testid="text-view">
      <div className="flex shrink-0 flex-wrap items-center gap-x-1 gap-y-1 border-b border-line px-3 py-1.5">
        <span className="min-w-0 max-w-[40%] truncate text-[12.5px] font-semibold text-ink" title={path}>
          {name}
        </span>
        <span
          className={cn("rounded-full px-2 py-px text-[11px]", save === "error" ? "bg-red-100 text-red-800" : dirty || save === "saving" ? "bg-amber-100 text-amber-800" : "bg-surface-4 text-ink-4")}
          data-testid="text-status"
          role="status"
        >
          {statusText}
        </span>
        <div className="ml-auto flex items-center gap-0.5">
          <Btn title={withKeys("Save", TEXT_SCOPE, "save")} onClick={() => void doSave()} disabled={readonly || !dirty} testid="text-save">
            Save
          </Btn>
          <Btn title={withKeys("Find in this file", TEXT_SCOPE, "find")} onClick={openFind} on={findOpen} testid="text-find-btn">
            Find
          </Btn>
          <Btn title={withKeys("Word wrap", TEXT_SCOPE, "wrap")} onClick={toggleWrap} on={wrap} testid="text-wrap">
            Wrap
          </Btn>
          <Btn title={wrap && lines > WRAP_NUMBERS_MAX ? "Line numbers need wrapping off in a file this long" : "Line numbers"} onClick={toggleNumbers} on={numbersOn} testid="text-numbers">
            1 2 3
          </Btn>
          <Btn title="Open with the Windows app for this file" onClick={() => onOpenDefault(path)}>
            Open with
          </Btn>
          <Btn title="Show in folder" onClick={() => onReveal(path)}>
            Show in folder
          </Btn>
        </div>
      </div>
      {info?.note && (
        <Banner resetOn={info.note}>
          <div className="mx-3 mb-1.5 mt-1.5 rounded-lg border border-line-2 bg-surface-2 py-1.5 pl-3 pr-9 text-[12.5px] text-ink-2" data-testid="text-note">
            {info.note}
          </div>
        </Banner>
      )}
      {draft !== null &&
        banner(
          "info",
          <>
            <span className="min-w-0 flex-1">Lastshot kept words you typed here before it last closed. Put them back?</span>
            {bbtn(
              "Put them back",
              () => {
                setText(draft);
                setDraft(null);
              },
              true,
            )}
            {bbtn("Discard", () => (setDraft(null), localStorage.removeItem(DRAFT(path))))}
          </>,
        )}
      {conflict &&
        banner(
          "warn",
          <>
            <span className="min-w-0 flex-1">This file changed outside Lastshot{dirty ? " while you were editing it too" : ""}.</span>
            {dirty && bbtn("Keep mine (replace it on save)", () => void doSave(true), true)}
            {bbtn(dirty ? "Use theirs (lose mine)" : "Reload", () => void load(true), !dirty)}
          </>,
          "text-conflict",
        )}
      {save === "error" && banner("warn", <><span className="min-w-0 flex-1">{saveError} Your words are still here.</span>{bbtn("Try again", () => void doSave(), true)}</>)}
      {findOpen && (
        <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-line bg-surface-2 px-3 py-1.5" data-testid="text-findbar">
          <input
            ref={findRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                e.stopPropagation();
                go(e.shiftKey ? -1 : 1);
              } else if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                closeFind();
              }
            }}
            placeholder="Find"
            aria-label="Find in this file"
            data-testid="text-find"
            className="h-7 w-52 rounded-md border border-line-2 bg-surface px-2 text-[12.5px] text-ink outline-none focus:border-accent"
          />
          <Btn title={withKeys("Previous match", TEXT_SCOPE, "find-prev")} onClick={() => go(-1)} disabled={!matches.length}>
            Prev
          </Btn>
          <Btn title={withKeys("Next match", TEXT_SCOPE, "find-next")} onClick={() => go(1)} disabled={!matches.length}>
            Next
          </Btn>
          <Btn title="Match case" onClick={() => setMatchCase((v) => !v)} on={matchCase}>
            Aa
          </Btn>
          <span className="text-[11.5px] text-ink-4" data-testid="text-find-count" role="status">
            {!query ? "" : matches.length === 0 ? "No matches" : `${cur >= 0 ? cur + 1 : "-"} of ${matches.length}${matches.length >= 5000 ? "+" : ""}`}
          </span>
          <Btn title="Close the find bar" onClick={closeFind}>
            Close
          </Btn>
        </div>
      )}
      <div className="relative flex min-h-0 flex-1">
        {numbersOn && (
          <pre
            ref={gutRef}
            aria-hidden="true"
            data-testid="text-gutter"
            className="m-0 shrink-0 select-none overflow-hidden border-r border-line bg-surface-2 text-right text-ink-4"
            style={{ ...font, width: `${digits + 2}ch`, padding: `${PAD}px 8px ${PAD}px 4px`, boxSizing: "content-box" }}
          >
            {gutter}
          </pre>
        )}
        <textarea
          ref={taRef}
          value={text}
          readOnly={readonly}
          spellCheck={false}
          autoCapitalize="off"
          autoComplete="off"
          wrap={wrap ? "soft" : "off"}
          aria-label={`Contents of ${name}`}
          data-testid="text-area"
          onChange={(e) => setText(e.target.value)}
          onScroll={syncGutter}
          onKeyDown={onTextKeyDown}
          onKeyUp={updateCaret}
          onClick={updateCaret}
          onSelect={updateCaret}
          className="min-w-0 flex-1 resize-none border-0 bg-transparent text-ink outline-none"
          style={{ ...font, padding: PAD, whiteSpace: wrap ? "pre-wrap" : "pre", overflowWrap: wrap ? "break-word" : "normal", tabSize: 4 }}
        />
        {/* the measuring box for wrapped line numbers: same fonts, never seen */}
        <div ref={mirrorRef} aria-hidden="true" className="pointer-events-none invisible absolute left-0 top-0 -z-10" style={{ ...font, whiteSpace: "pre-wrap", overflowWrap: "break-word", visibility: "hidden", height: 0, overflow: "hidden" }} />
      </div>
      <div className="flex shrink-0 items-center gap-3 border-t border-line px-3 py-1 text-[11px] text-ink-4" data-testid="text-footer">
        <span>
          Ln {caret.line}, Col {caret.col}
        </span>
        <span>{lines.toLocaleString()} lines</span>
        <span className="ml-auto">{info ? mb(info.bytes) : ""}</span>
        <span>{info?.crlf ? "CRLF" : "LF"}</span>
        <span>{info?.bom ? "UTF-8 with BOM" : "UTF-8"}</span>
      </div>
    </div>
  );
}
