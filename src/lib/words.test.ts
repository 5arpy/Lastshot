import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { ALLOW, NEVER, WORDS } from "./words";
import { formatSeconds } from "./format";

const SRC = resolve(__dirname, "..");
const RUST = resolve(__dirname, "..", "..", "src-tauri", "src");

/** Files that other rounds own right now or that hold the mapper's own sentences: left for their round (see the handoff). */
const SKIP = [
  "lib/words.ts",
  "lib/words.test.ts",
  "lib/simEngine.ts", // the dev-only simulator
  "lib/settingsSearch.ts", // the synonym table holds the old words on purpose, so a search for them still finds the row
  "lib/errors.ts", // EC1: the mapper
  "errors.rs", // EC1: the mapper
  "recorder.rs", // the recording round (wt-rec2)
  "guard.rs", // the recording round (wt-rec2)
];

function walk(dir: string, exts: string[], out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) {
      if (n === "node_modules" || n === "target") continue;
      walk(p, exts, out);
    } else if (exts.some((e) => n.endsWith(e)) && !/\.test\.tsx?$/.test(n) && !n.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

interface Piece {
  text: string;
  line: number;
}

/** The text a user can read in a TS or TSX file: string literals with a space in them, template text and JSX text. Comments are dropped. */
export function textPieces(src: string, jsx: boolean): Piece[] {
  const out: Piece[] = [];
  let line = 1;
  let code = "";
  let codeLine = 1;
  const flushCode = () => {
    if (jsx) {
      // JSX text sits between a ">" and a "<" and has words, no "=", ";" or braces.
      const re = />([^<>{}=;]*[A-Za-z]{2,}[^<>{}=;]*)</g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(code))) {
        const t = m[1].replace(/\s+/g, " ").trim();
        if (/\S+\s+\S+/.test(t) || /^[A-Z][a-z]+$/.test(t)) out.push({ text: t, line: codeLine + code.slice(0, m.index).split("\n").length - 1 });
      }
    }
    code = "";
  };
  let i = 0;
  const n = src.length;
  codeLine = 1;
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === "/" && d === "/") {
      while (i < n && src[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && d === "*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end < 0 ? n : end + 2;
      line += src.slice(i, stop).split("\n").length - 1;
      i = stop;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      // A quote that is an apostrophe inside JSX text is not a string: only a quote after code punctuation opens one.
      const prev = code.trimEnd().slice(-1);
      if (c === "'" && /[A-Za-z]/.test(code.slice(-1)) && !/[=(,:?|&+\[{]$/.test(code.trimEnd())) {
        code += c;
        i++;
        continue;
      }
      void prev;
      const start = i;
      const startLine = line;
      i++;
      let body = "";
      while (i < n) {
        const ch = src[i];
        if (ch === "\\") {
          body += src.slice(i, i + 2);
          i += 2;
          continue;
        }
        if (ch === "\n") line++;
        if (c === "`" && ch === "$" && src[i + 1] === "{") {
          // skip the expression (nested braces)
          let depth = 0;
          while (i < n) {
            if (src[i] === "{") depth++;
            if (src[i] === "}") {
              depth--;
              if (depth === 0) {
                i++;
                break;
              }
            }
            if (src[i] === "\n") line++;
            i++;
          }
          body += " ";
          continue;
        }
        if (ch === c) {
          i++;
          break;
        }
        if (c !== "`" && ch === "\n") break;
        body += ch;
        i++;
      }
      void start;
      if ((/\s/.test(body.trim()) || /^[A-Z][a-z]+$/.test(body)) && /[A-Za-z]{2}/.test(body)) out.push({ text: body, line: startLine });
      code += "\0";
      continue;
    }
    if (c === "\n") line++;
    code += c;
    i++;
  }
  flushCode();
  return out;
}

/** Rust: string literals with a space in them, minus log lines and comments. */
export function rustPieces(src: string): Piece[] {
  const out: Piece[] = [];
  const lines = src.split("\n");
  let inTest = false;
  lines.forEach((ln, idx) => {
    if (/^#\[cfg\(test\)\]/.test(ln)) inTest = true;
    if (inTest) return;
    const t = ln.trim();
    if (t.startsWith("//") || /\b(log::|eprintln!|println!|debug_assert|assert|panic!|expect\()/.test(ln)) return;
    const code = ln.replace(/\/\/.*$/, (m) => (/"/.test(m) ? m : ""));
    const re = /"((?:[^"\\]|\\.)*)"/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(code))) {
      // A string that starts with "[tag]" is a log line.
      if (!m[1].startsWith("[") && /\s/.test(m[1].trim()) && /[A-Za-z]{2}/.test(m[1])) out.push({ text: m[1], line: idx + 1 });
    }
  });
  return out;
}

/** Tailwind class names, to tell a class list from a sentence. */
const TW = /^(?:[a-z-]+:)*!?(?:flex|grid|text|bg|border|px|py|pl|pr|pt|pb|p|m|mx|my|mt|mb|ml|mr|w|h|min|max|gap|rounded|font|items|justify|absolute|relative|fixed|hidden|block|inline|shadow|ring|opacity|transition|z|cursor|overflow|space|select|pointer|whitespace|truncate|leading|tracking|underline|uppercase|animate|group|touch|sr|grow|shrink|top|left|right|bottom|inset|self|col|row|place|order|outline|fill|stroke|backdrop|divide|decoration|object|aspect)(?:-[^ ]+)?$/;

/** A Tailwind class list is code, not text. */
function isClassList(text: string): boolean {
  return text.split(/\s+/).filter((t) => TW.test(t)).length >= 2;
}

function allowed(file: string, text: string): boolean {
  if (isClassList(text)) return true;
  return ALLOW.some((a) => file.endsWith(a.file) && text.includes(a.has));
}

export function findBanned(): string[] {
  const hits: string[] = [];
  const check = (file: string, pieces: Piece[]) => {
    for (const p of pieces) {
      for (const n of NEVER) {
        if (n.only === "ts" && file.startsWith("src-tauri/")) continue;
        const m = n.re.exec(p.text);
        if (m && !allowed(file, p.text)) hits.push(`${file}:${p.line} "${m[0]}" (say ${n.say}) in: ${p.text.slice(0, 90)}`);
      }
    }
  };
  for (const f of walk(SRC, [".ts", ".tsx"])) {
    const rel = relative(SRC, f).replace(/\\/g, "/");
    if (SKIP.some((s) => rel.endsWith(s))) continue;
    check(rel, textPieces(readFileSync(f, "utf8"), f.endsWith(".tsx")));
  }
  for (const f of walk(RUST, [".rs"])) {
    const rel = "src-tauri/" + relative(RUST, f).replace(/\\/g, "/");
    if (SKIP.some((s) => rel.endsWith(s))) continue;
    check(rel, rustPieces(readFileSync(f, "utf8")));
  }
  return hits;
}

describe("one word per thing", () => {
  it("has no banned word in the visible strings", () => {
    const hits = findBanned();
    if (process.env.WORDS_LIST) console.log(hits.join("\n"));
    expect(hits).toEqual([]);
  }, 30_000); // reads every source file: slow when the PC is busy

  it("names every thing once", () => {
    const names = Object.values(WORDS);
    expect(new Set(names).size).toBe(names.length);
    expect(WORDS.showInFolder).toBe("Show in folder");
    expect(WORDS.pinToScreen).toBe("Pin to screen");
  });

  it("writes lengths as 30 s and 2 min", () => {
    expect(formatSeconds(30)).toBe("30 s");
    expect(formatSeconds(120)).toBe("2 min");
    expect(formatSeconds(90)).toBe("1.5 min");
    expect(formatSeconds(3600)).toBe("1 h");
    expect(formatSeconds(0)).toBe("0 s");
  });

  it("reads strings the way a user sees them", () => {
    const p = textPieces(`const a = "Show in Explorer"; // hotkey\nconst b = 'x-y'; /* buffer */\n<p>Hello there</p>`, true);
    expect(p.map((x) => x.text)).toEqual(["Show in Explorer", "Hello there"]);
  });

  it("catches a banned word and lets code words and class lists through", () => {
    expect(NEVER.some((n) => n.re.test("Press the hotkey"))).toBe(true);
    expect(NEVER.some((n) => n.re.test("hotkeySave"))).toBe(false);
    expect(NEVER.some((n) => n.re.test("Show in File Explorer"))).toBe(true);
    expect(NEVER.some((n) => n.re.test("Save replay"))).toBe(false);
    expect(NEVER.some((n) => n.re.test("ECO (battery)"))).toBe(true);
    expect(NEVER.some((n) => n.re.test("Free the prepared frames"))).toBe(true);
    expect(NEVER.some((n) => n.re.test("Oscilloscope"))).toBe(true);
    expect(NEVER.some((n) => n.re.test("ecoRamFreeGbs"))).toBe(false);
    expect(isClassList("flex items-center text-color gap-2")).toBe(true);
  });
});
