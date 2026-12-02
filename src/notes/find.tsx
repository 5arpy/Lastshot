import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { withKeys } from "../lib/shortcuts";
import { parseDoc, serializeDoc } from "./md";

/**
 * Find (Ctrl+F) and replace (Ctrl+H) in the open note. Matches are marked in the
 * shown text with the browser's own highlight (no extra markup, so the editor
 * is untouched); Enter / Shift+Enter walk them, Esc closes. Replace works on the
 * note's text blocks (cards and code are left alone).
 */
type HL = { add: (r: Range) => void };
const hlApi = (): { highlights?: Map<string, unknown>; Highlight?: new (...r: Range[]) => HL } => ({ highlights: (CSS as unknown as { highlights?: Map<string, unknown> }).highlights, Highlight: (globalThis as unknown as { Highlight?: new (...r: Range[]) => HL }).Highlight });

export function findRanges(root: HTMLElement, q: string): Range[] {
  const out: Range[] = [];
  if (!q) return out;
  const needle = q.toLowerCase();
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => ((n.parentElement?.closest("textarea,input,script,style,[data-find-skip]")) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  for (let n = w.nextNode(); n; n = w.nextNode()) {
    const t = (n.nodeValue ?? "").toLowerCase();
    for (let i = t.indexOf(needle); i >= 0; i = t.indexOf(needle, i + needle.length)) {
      const r = document.createRange();
      r.setStart(n, i);
      r.setEnd(n, i + needle.length);
      out.push(r);
      if (out.length >= 2000) return out;
    }
  }
  return out;
}

/** Replaces `q` (any case) in the text blocks; `only` = the nth match, else all. Returns the new text and the count. */
export function replaceInText(text: string, q: string, to: string, only?: number): { text: string; n: number } {
  if (!q) return { text, n: 0 };
  const d = parseDoc(text);
  const needle = q.toLowerCase();
  let seen = 0;
  let n = 0;
  for (const b of d.blocks) {
    if (b.kind !== "text") continue;
    const low = b.raw.toLowerCase();
    let out = "";
    let at = 0;
    for (let i = low.indexOf(needle); i >= 0; i = low.indexOf(needle, at)) {
      out += b.raw.slice(at, i);
      if (only === undefined || only === seen) {
        out += to;
        n++;
      } else out += b.raw.slice(i, i + q.length);
      seen++;
      at = i + q.length;
    }
    b.raw = out + b.raw.slice(at);
  }
  return { text: n ? serializeDoc(d) : text, n };
}

export default function FindBar({ root, text, replace, onReplaceMode, onText, onClose, version }: { root: HTMLElement | null; text: string; replace: boolean; onReplaceMode: (v: boolean) => void; onText: (t: string) => void; onClose: () => void; version: unknown }) {
  const [q, setQ] = useState(() => window.getSelection()?.toString().slice(0, 80).split("\n")[0] ?? "");
  const [to, setTo] = useState("");
  const [cur, setCur] = useState(0);
  const [count, setCount] = useState(0);
  const ranges = useRef<Range[]>([]);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, [replace]);

  // Re-find when the query or the note changes.
  useLayoutEffect(() => {
    if (!root) return;
    const t = window.setTimeout(() => {
      ranges.current = findRanges(root, q);
      setCount(ranges.current.length);
      setCur((c) => (ranges.current.length ? Math.min(c, ranges.current.length - 1) : 0));
    }, 60);
    return () => window.clearTimeout(t);
  }, [root, q, text, version]);

  // Paint and scroll to the current one.
  useEffect(() => {
    const { highlights, Highlight } = hlApi();
    if (!highlights || !Highlight) return;
    const all = new Highlight(...ranges.current.filter((_, i) => i !== cur));
    highlights.set("note-find", all);
    const one = new Highlight();
    if (ranges.current[cur]) one.add(ranges.current[cur]);
    highlights.set("note-find-cur", one);
    ranges.current[cur]?.startContainer.parentElement?.scrollIntoView({ block: "center", behavior: "auto" });
  }, [cur, count, q, text]);
  useEffect(
    () => () => {
      const { highlights } = hlApi();
      highlights?.delete("note-find");
      highlights?.delete("note-find-cur");
    },
    [],
  );

  const step = (d: number) => count > 0 && setCur((c) => (c + d + count) % count);
  const one = () => {
    if (!q || !count) return;
    const r = replaceInText(text, q, to, cur);
    if (r.n) onText(r.text);
  };
  const all = () => {
    if (!q) return;
    const r = replaceInText(text, q, to);
    if (r.n) onText(r.text);
  };
  const btn = "h-6 rounded px-1.5 text-[12px] text-ink-3 hover:bg-surface-4 disabled:opacity-35";
  return (
    <div className="flex shrink-0 flex-col gap-1 border-b border-line bg-surface-2 px-3 py-1.5" role="search" aria-label="Find in this note" data-testid="note-find">
      <div className="flex items-center gap-1.5">
        <input
          ref={input}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") (e.preventDefault(), step(e.shiftKey ? -1 : 1));
            else if (e.key === "Escape") (e.preventDefault(), e.stopPropagation(), onClose());
          }}
          placeholder="Find in this note"
          aria-label="Find in this note"
          className="h-7 w-[220px] rounded-md border border-line-2 bg-surface px-2 text-[12.5px] text-ink placeholder:text-ink-5 focus:border-accent focus:outline-none"
        />
        <span className="w-[70px] text-[11.5px] text-ink-4" aria-live="polite">{q ? (count ? `${cur + 1} of ${count}` : "No match") : ""}</span>
        <button type="button" className={btn} onClick={() => step(-1)} disabled={!count} title="Previous match, Shift plus Enter" aria-label="Previous match">&#8593;</button>
        <button type="button" className={btn} onClick={() => step(1)} disabled={!count} title="Next match, Enter" aria-label="Next match">&#8595;</button>
        {!replace && <button type="button" className={btn} onClick={() => onReplaceMode(true)} title={withKeys("Replace", "notes", "replace")}>Replace</button>}
        <button type="button" className={`${btn} ml-auto`} onClick={onClose} title="Close, Esc key" aria-label="Close find">&#10005;</button>
      </div>
      {replace && (
        <div className="flex items-center gap-1.5">
          <input
            value={to}
            onChange={(e) => setTo(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") (e.preventDefault(), one());
              else if (e.key === "Escape") (e.preventDefault(), e.stopPropagation(), onClose());
            }}
            placeholder="Replace with"
            aria-label="Replace with"
            className="h-7 w-[220px] rounded-md border border-line-2 bg-surface px-2 text-[12.5px] text-ink placeholder:text-ink-5 focus:border-accent focus:outline-none"
          />
          <button type="button" className={btn} onClick={one} disabled={!count}>Replace</button>
          <button type="button" className={btn} onClick={all} disabled={!count}>Replace all</button>
        </div>
      )}
    </div>
  );
}
