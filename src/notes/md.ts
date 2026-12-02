/**
 * The note as text, cut into blocks (Notes, Free). A note is Markdown; clips,
 * files and folders are fenced blocks tagged `lsclip`, `lsfile`, `lsfolder`
 * (`key: value` lines), so every other app shows them as plain code.
 *
 * The editor works on blocks: a block is a run of non-blank lines (a code
 * fence stays whole, blank lines inside included). `parseDoc` and
 * `serializeDoc` round-trip the text exactly, blank lines and all, so opening
 * and saving a note never changes what the user did not touch.
 */

export type CardKind = "clip" | "file" | "folder";
export interface Block {
  kind: "text" | CardKind;
  /** The block's lines joined by "\n" (no trailing newline). */
  raw: string;
  /** Blank lines after it. */
  gap: number;
}
export interface Doc {
  /** Blank lines before the first block. */
  lead: number;
  blocks: Block[];
}

const CARD_TAGS: Record<string, CardKind> = { lsclip: "clip", lsfile: "file", lsfolder: "folder" };
const FENCE = /^ {0,3}(```+|~~~+)\s*([\w-]*)/;

export const normalize = (t: string) => t.replace(/\r\n?/g, "\n");

export function parseDoc(text: string): Doc {
  const lines = normalize(text).split("\n");
  const doc: Doc = { lead: 0, blocks: [] };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === "") {
      const last = doc.blocks[doc.blocks.length - 1];
      if (last) last.gap++;
      else doc.lead++;
      i++;
      continue;
    }
    const f = FENCE.exec(line);
    if (f) {
      const mark = f[1][0].repeat(f[1].length);
      let j = i + 1;
      while (j < lines.length && !(lines[j].trim().startsWith(mark) && lines[j].trim().replace(/[`~]/g, "") === "")) j++;
      const end = Math.min(j, lines.length - 1);
      doc.blocks.push({ kind: CARD_TAGS[f[2].toLowerCase()] ?? "text", raw: lines.slice(i, end + 1).join("\n"), gap: 0 });
      i = end + 1;
      continue;
    }
    let j = i + 1;
    while (j < lines.length && lines[j].trim() !== "" && !FENCE.test(lines[j])) j++;
    doc.blocks.push({ kind: "text", raw: lines.slice(i, j).join("\n"), gap: 0 });
    i = j;
  }
  return doc;
}

export function serializeDoc(d: Doc): string {
  const out: string[] = [];
  for (let i = 0; i < d.lead; i++) out.push("");
  for (const b of d.blocks) {
    out.push(...b.raw.split("\n"));
    for (let i = 0; i < b.gap; i++) out.push("");
  }
  return out.join("\n");
}

/** The fields of a card block. */
export function cardFields(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  const lines = raw.split("\n");
  for (const l of lines.slice(1)) {
    if (/^\s*(```|~~~)/.test(l)) break;
    const m = /^([a-z][\w-]*):\s?(.*)$/i.exec(l);
    if (m) out[m[1].toLowerCase()] = m[2].trim();
  }
  return out;
}

export function cardRaw(kind: CardKind, fields: Record<string, string | number | undefined>): string {
  const body = Object.entries(fields)
    .filter(([, v]) => v !== undefined && v !== "")
    .map(([k, v]) => `${k}: ${String(v).replace(/\n/g, " ")}`);
  return ["```ls" + kind, ...body, "```"].join("\n");
}

// ------------------------------------------------------------ lines

export interface ListLine {
  indent: string;
  /** "-", "*", "1." */
  marker: string;
  task: "" | " " | "x";
  /** What follows the marker. */
  rest: string;
  /** Text length of the whole prefix (indent, marker, box). */
  prefix: number;
}

export function listLine(line: string): ListLine | null {
  const m = /^(\s*)([-*+]|\d{1,9}[.)])\s+(?:\[([ xX])\]\s+)?(.*)$/.exec(line) ?? /^(\s*)([-*+]|\d{1,9}[.)])()()$/.exec(line);
  if (!m) return null;
  const task = (m[3] ?? "") as "" | " " | "x";
  const prefix = line.length - (m[4] ?? "").length;
  return { indent: m[1], marker: m[2], task: task === "" ? "" : task === " " ? " " : "x", rest: m[4] ?? "", prefix };
}

/** What a new line after this list line starts with. */
export function nextPrefix(l: ListLine): string {
  const num = /^(\d+)([.)])$/.exec(l.marker);
  const marker = num ? `${Number(num[1]) + 1}${num[2]}` : l.marker;
  return `${l.indent}${marker} ${l.task ? "[ ] " : ""}`;
}

/** Ticks or unticks the task on a line; null when it has none. */
export function toggleTask(line: string): string | null {
  const m = /^(\s*(?:[-*+]|\d+[.)])\s+\[)([ xX])(\].*)$/.exec(line);
  return m ? `${m[1]}${m[2] === " " ? "x" : " "}${m[3]}` : null;
}

/** Makes a plain line a task (or back); a list line gets a box, a plain line a list marker too. */
export function makeTask(line: string): string {
  const t = toggleTask(line);
  if (t) return t;
  const l = listLine(line);
  if (l) return `${l.indent}${l.marker} [ ] ${l.rest}`;
  const m = /^(\s*)(.*)$/.exec(line)!;
  return `${m[1]}- [ ] ${m[2]}`;
}

export interface Heading {
  level: number;
  text: string;
  /** Index of the block it starts in, and the line inside it. */
  block: number;
}

export function headings(d: Doc): Heading[] {
  const out: Heading[] = [];
  d.blocks.forEach((b, bi) => {
    if (b.kind !== "text" || /^ {0,3}(```|~~~)/.test(b.raw)) return;
    for (const l of b.raw.split("\n")) {
      const m = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(l);
      if (m && m[2]) out.push({ level: m[1].length, text: m[2], block: bi });
    }
  });
  return out;
}

/** Tags written as #word in the text (not in code, not headings). */
export function tagsOf(text: string): string[] {
  const out = new Set<string>();
  let fence = false;
  for (const line of normalize(text).split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) {
      fence = !fence;
      continue;
    }
    if (fence) continue;
    for (const m of line.matchAll(/(^|[\s(])#([\p{L}\p{N}_/-]*\p{L}[\p{L}\p{N}_/-]*)/gu)) out.add(m[2].toLowerCase());
  }
  return [...out];
}

// ------------------------------------------------------------ times

/** "1:42", "1:02:03" in text to seconds. */
export function parseStamp(s: string): number | null {
  const m = /^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})$/.exec(s.trim());
  if (!m) return null;
  return (m[1] ? Number(m[1]) * 3600 : 0) + Number(m[2]) * 60 + Number(m[3]);
}

export const STAMP_RE = /\[((?:\d{1,2}:)?\d{1,2}:\d{2})\](?!\()/g;

/** The note's blocks as plain text lines for the title and the list. */
export function firstLine(text: string): string {
  for (const l of normalize(text).split("\n")) {
    const t = l.replace(/^#+\s*/, "").trim();
    if (t && !t.startsWith("```")) return t.slice(0, 80);
  }
  return "";
}

/** Plain-text export: the note as Markdown with cards as readable lines (Copy as Markdown). */
export function exportMarkdown(text: string): string {
  const d = parseDoc(text);
  const blocks = d.blocks.map((b) => {
    if (b.kind === "text") return { ...b };
    const f = cardFields(b.raw);
    const name = (f.title || f.path || "").split(/[\\/]/).pop() ?? "";
    const label = b.kind === "clip" ? `Clip: ${name}${f.at ? ` at ${f.at}` : ""}` : b.kind === "file" ? `File: ${name}` : `Folder: ${name}`;
    return { ...b, kind: "text" as const, raw: `**${label}**` };
  });
  return serializeDoc({ lead: d.lead, blocks });
}

/** A file name for a note title: "Review: round 3" → "Review round 3". */
export const fileSafe = (s: string) => s.replace(/[<>:"/\\|?*\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().replace(/[. ]+$/, "").slice(0, 80);
