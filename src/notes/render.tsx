/**
 * Markdown shown the way it reads (a block that is not being edited). Small
 * on purpose: headings, lists, tasks, quotes, code, tables, rules, and inline
 * bold / italic / code / links / pictures / [[note links]] / #tags / [1:42]
 * times. Nothing here loads anything from the network; a link opens only on
 * the user's click.
 */
import { memo, type ReactNode } from "react";
import { cn } from "../utils/cn";
import { listLine } from "./md";
import { parseStamp } from "./md";

export interface RenderCtx {
  /** A picture in the note's folder (a relative path) as a URL the window may load. */
  image: (rel: string) => string;
  onStamp: (seconds: number) => void;
  onLink: (url: string) => void;
  onWiki: (name: string, newTab: boolean) => void;
  onTag: (tag: string) => void;
  /** Does a note by this name exist (a link to nothing is drawn faded). */
  wikiExists: (name: string) => boolean;
}

// A picture's path may have spaces ("assets/clips per app.png") or be written <like this>.
const INLINE = /!\[([^\]]*)\]\(<?([^)<>\n]*[^)<>\s])>?\)|\[\[([^\]\n]+)\]\]|\[([^\]\n]+)\]\(([^)\s]+)\)|\[((?:\d{1,2}:)?\d{1,2}:\d{2})\](?!\()|`([^`\n]+)`|\*\*(\S(?:.*?\S)??)\*\*|~~(\S(?:.*?\S)??)~~|\*(\S(?:[^*\n]*?\S)?)\*|(https?:\/\/[^\s<>)\]]+)|(^|[\s(])#([\p{L}\p{N}_/-]*\p{L}[\p{L}\p{N}_/-]*)/gu;

/** Past this a line is shown as plain text: the lazy patterns above are quadratic on very long lines. */
export const INLINE_MAX_CHARS = 4000;
/** At most this many inline pieces in one run of text (each match moves forward, so this only guards a future bug). */
const INLINE_MAX_PIECES = 4000;

/**
 * Inline Markdown to nodes.
 *
 * Each call has its OWN regex: bold, italic, strike and link text are parsed
 * again inside (a recursive call), and a shared global regex had its
 * `lastIndex` reset by that inner call, so the outer loop found the same
 * bold again forever and grew without end (the welcome note froze the app
 * and ran the window out of memory, 2026-12-06). The loop also stops when a
 * match does not move forward, and after INLINE_MAX_PIECES pieces.
 */
export function inline(text: string, ctx: RenderCtx, k = "i"): ReactNode[] {
  if (text.length > INLINE_MAX_CHARS) return [text];
  const out: ReactNode[] = [];
  let last = 0;
  let n = 0;
  const re = new RegExp(INLINE.source, INLINE.flags);
  for (let m = re.exec(text); m; m = re.exec(text)) {
    // No progress, or far too many pieces: the rest is plain text, never a loop.
    if (n >= INLINE_MAX_PIECES || re.lastIndex <= last) break;
    if (m.index > last) out.push(text.slice(last, m.index));
    const key = `${k}${n++}`;
    if (m[2] !== undefined) {
      const rel = m[2].trim().replace(/%20/g, " ");
      const src = /^[a-z]+:/i.test(rel) && !/^file:/i.test(rel) ? "" : ctx.image(rel);
      out.push(src ? <img key={key} src={src} alt={m[1]} loading="lazy" decoding="async" draggable={false} className="my-1 block max-h-[420px] max-w-full rounded-md border border-line" /> : <span key={key} className="text-ink-5">[picture: {m[1] || m[2]}]</span>);
    } else if (m[3] !== undefined) {
      const name = m[3].split("|")[0].trim();
      const shown = m[3].includes("|") ? m[3].split("|").slice(1).join("|") : m[3];
      const ok = ctx.wikiExists(name);
      out.push(
        <a key={key} role="link" tabIndex={0} data-wiki={name} className={cn("cursor-pointer rounded-sm underline decoration-dotted underline-offset-2 hover:bg-accent-wash", ok ? "text-accent-fg" : "text-ink-5")} title={ok ? `Open ${name}` : `${name}: no such note yet (Enter creates it)`}>
          {shown}
        </a>,
      );
    } else if (m[4] !== undefined) {
      out.push(
        <a key={key} role="link" tabIndex={0} data-url={m[5]} className="cursor-pointer text-accent-fg underline underline-offset-2 hover:text-accent-hover" title={m[5]}>
          {inline(m[4], ctx, key)}
        </a>,
      );
    } else if (m[6] !== undefined) {
      const t = parseStamp(m[6]);
      out.push(
        <button key={key} type="button" data-stamp={t ?? 0} className="mx-0.5 rounded bg-accent-wash px-1 font-mono text-[0.85em] font-semibold text-accent-fg hover:bg-accent hover:text-white" title={`Open the clip at ${m[6]}`}>
          {m[6]}
        </button>,
      );
    } else if (m[7] !== undefined) {
      out.push(<code key={key} className="rounded bg-surface-4 px-1 py-px font-mono text-[0.88em]">{m[7]}</code>);
    } else if (m[8] !== undefined) {
      out.push(<strong key={key}>{inline(m[8], ctx, key)}</strong>);
    } else if (m[9] !== undefined) {
      out.push(<s key={key} className="text-ink-4">{inline(m[9], ctx, key)}</s>);
    } else if (m[10] !== undefined) {
      out.push(<em key={key}>{inline(m[10], ctx, key)}</em>);
    } else if (m[11] !== undefined) {
      const url = m[11].replace(/[.,;:!?]+$/, "");
      out.push(
        <a key={key} role="link" tabIndex={0} data-url={url} className="cursor-pointer text-accent-fg underline underline-offset-2 hover:text-accent-hover" title={url}>
          {url}
        </a>,
      );
      re.lastIndex = m.index + url.length;
      last = re.lastIndex;
      continue;
    } else if (m[13] !== undefined) {
      out.push(m[12]);
      out.push(
        <a key={key} role="link" tabIndex={0} data-tag={m[13]} className="cursor-pointer rounded-full bg-surface-4 px-1.5 py-px text-[0.85em] text-ink-3 hover:bg-accent-wash hover:text-accent-fg" title={`Notes tagged #${m[13]}`}>
          #{m[13]}
        </a>,
      );
    }
    last = re.lastIndex;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

type Piece =
  | { t: "h"; level: number; text: string; off: number; line: number }
  | { t: "p"; text: string; off: number; line: number }
  | { t: "li"; text: string; off: number; line: number; indent: number; marker: string; task: "" | " " | "x" }
  | { t: "q"; text: string; off: number; line: number }
  | { t: "hr"; off: number; line: number }
  | { t: "code"; lang: string; text: string; off: number; line: number }
  | { t: "table"; rows: string[][]; head: boolean; off: number; line: number };

/** A block's lines as pieces, each with where its text starts in the raw block and its line number. */
export function pieces(raw: string): Piece[] {
  const lines = raw.split("\n");
  const out: Piece[] = [];
  let off = 0;
  const starts: number[] = [];
  for (const l of lines) {
    starts.push(off);
    off += l.length + 1;
  }
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const f = /^ {0,3}(```+|~~~+)\s*([\w-]*)/.exec(l);
    if (f) {
      let j = i + 1;
      while (j < lines.length && !lines[j].trim().startsWith(f[1][0].repeat(3))) j++;
      out.push({ t: "code", lang: f[2], text: lines.slice(i + 1, j).join("\n"), off: starts[i], line: i });
      i = j;
      continue;
    }
    let m: RegExpExecArray | null;
    if ((m = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(l))) {
      out.push({ t: "h", level: m[1].length, text: m[2], off: starts[i] + l.indexOf(m[2], m[1].length), line: i });
    } else if (/^ {0,3}([-*_])(\s*\1){2,}\s*$/.test(l)) {
      out.push({ t: "hr", off: starts[i], line: i });
    } else if (/^\s*\|.*\|\s*$/.test(l) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(lines[i + 1])) {
      const cells = (s: string) => s.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
      const rows = [cells(l)];
      let j = i + 2;
      while (j < lines.length && /^\s*\|.*\|\s*$/.test(lines[j])) rows.push(cells(lines[j++]));
      out.push({ t: "table", rows, head: true, off: starts[i], line: i });
      i = j - 1;
    } else if ((m = /^\s*>\s?(.*)$/.exec(l))) {
      out.push({ t: "q", text: m[1], off: starts[i] + l.indexOf(">") + (l[l.indexOf(">") + 1] === " " ? 2 : 1), line: i });
    } else {
      const ll = listLine(l);
      if (ll) out.push({ t: "li", text: ll.rest, off: starts[i] + ll.prefix, line: i, indent: Math.floor(ll.indent.replace(/\t/g, "  ").length / 2), marker: ll.marker, task: ll.task });
      else out.push({ t: "p", text: l, off: starts[i], line: i });
    }
  }
  return out;
}

interface BlockProps {
  raw: string;
  ctx: RenderCtx;
  onToggle: (line: number) => void;
  /** The user clicked in the text: edit, with the caret at this offset of the raw text. */
  onEdit: (caret: number) => void;
}

function RenderBlockImpl({ raw, ctx, onToggle, onEdit }: BlockProps) {
  const ps = pieces(raw);
  const click = (e: React.MouseEvent) => {
    const el = e.target as HTMLElement;
    const a = el.closest("[data-url],[data-wiki],[data-tag],[data-stamp]") as HTMLElement | null;
    if (a && e.button === 0) {
      e.preventDefault();
      e.stopPropagation();
      if (a.dataset.url) ctx.onLink(a.dataset.url);
      else if (a.dataset.wiki) ctx.onWiki(a.dataset.wiki, e.ctrlKey || e.metaKey);
      else if (a.dataset.tag) ctx.onTag(a.dataset.tag);
      else if (a.dataset.stamp) ctx.onStamp(Number(a.dataset.stamp));
      return;
    }
    if (el.closest("input[type=checkbox],pre button")) return;
    // Edit here: the caret goes where the click was, as far as the text lines up.
    const host = el.closest("[data-off]") as HTMLElement | null;
    let caret = raw.length;
    if (host) {
      const base = Number(host.dataset.off);
      const len = Number(host.dataset.len ?? 0);
      let at = len;
      const doc = document as Document & { caretRangeFromPoint?: (x: number, y: number) => Range | null };
      const r = doc.caretRangeFromPoint?.(e.clientX, e.clientY);
      if (r && host.contains(r.startContainer)) {
        const pre = document.createRange();
        pre.selectNodeContents(host);
        pre.setEnd(r.startContainer, r.startOffset);
        at = Math.min(len, pre.toString().length);
      }
      caret = base + at;
    }
    onEdit(caret);
  };
  return (
    <div onClick={click} className="note-block cursor-text">
      {ps.map((p, i) => {
        const key = `${p.line}-${i}`;
        switch (p.t) {
          case "h": {
            const sizes = ["", "text-[1.7em] font-bold", "text-[1.4em] font-bold", "text-[1.2em] font-semibold", "text-[1.08em] font-semibold", "font-semibold", "font-semibold text-ink-3"];
            return (
              <div key={key} role="heading" aria-level={p.level} data-off={p.off} data-len={p.text.length} className={cn("mt-3 mb-1 leading-tight text-ink", sizes[p.level], p.level <= 2 && "mt-5")}>
                {inline(p.text, ctx, key)}
              </div>
            );
          }
          case "hr":
            return <hr key={key} className="my-3 border-line-2" />;
          case "q":
            return (
              <div key={key} data-off={p.off} data-len={p.text.length} className="border-l-[3px] border-line-3 pl-3 text-ink-3">
                {inline(p.text, ctx, key) as ReactNode}
              </div>
            );
          case "li":
            return (
              <div key={key} className="flex items-start gap-1.5 py-px" style={{ paddingLeft: `${p.indent * 1.25}rem` }}>
                {p.task ? (
                  <input
                    type="checkbox"
                    checked={p.task === "x"}
                    onChange={() => onToggle(p.line)}
                    onClick={(e) => e.stopPropagation()}
                    aria-label={p.text || "task"}
                    className="mt-[0.32em] h-[15px] w-[15px] shrink-0 cursor-pointer accent-[var(--color-accent)]"
                  />
                ) : (
                  <span className="w-4 shrink-0 text-center text-ink-4" aria-hidden="true">
                    {/^\d/.test(p.marker) ? p.marker : "•"}
                  </span>
                )}
                <span data-off={p.off} data-len={p.text.length} className={cn("min-w-0 flex-1", p.task === "x" && "text-ink-4 line-through decoration-ink-5")}>
                  {inline(p.text, ctx, key)}
                </span>
              </div>
            );
          case "code":
            return (
              <pre key={key} className="my-1.5 overflow-x-auto rounded-md border border-line bg-surface-2 p-2.5 font-mono text-[0.85em] leading-snug text-ink-2">
                {p.text}
              </pre>
            );
          case "table":
            return (
              <div key={key} className="my-1.5 overflow-x-auto">
                <table className="min-w-[50%] border-collapse text-[0.95em]">
                  <thead>
                    <tr>
                      {p.rows[0].map((c, ci) => (
                        <th key={ci} className="border border-line-2 bg-surface-2 px-2 py-1 text-left font-semibold">
                          {inline(c, ctx, `${key}h${ci}`)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {p.rows.slice(1).map((r, ri) => (
                      <tr key={ri}>
                        {p.rows[0].map((_, ci) => (
                          <td key={ci} className="border border-line-2 px-2 py-1">
                            {inline(r[ci] ?? "", ctx, `${key}r${ri}c${ci}`)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          default:
            return (
              <div key={key} data-off={p.off} data-len={p.text.length} className="min-h-[1.4em] whitespace-pre-wrap">
                {inline(p.text, ctx, key)}
              </div>
            );
        }
      })}
    </div>
  );
}

export const RenderBlock = memo(RenderBlockImpl);
