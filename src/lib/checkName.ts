/**
 * One check for every name box (card app-keys-after-click T20): a file, a folder, a note, a clip, a
 * project, a track. It says what is wrong in words the user can act on, and offers the next free
 * "name (2)" when the name is taken. Windows' rules, because the name usually becomes a file name.
 */
import type { Parsed } from "./commitBox";

export const NAME_MAX = 120;
const ILLEGAL = /[<>:"/\\|?*\u0000-\u001f]/;
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export interface NameRules {
  /** Names already taken beside this one (compared without case, as Windows does). */
  taken?: Iterable<string>;
  /** The name being edited (it may stay as it is). */
  current?: string;
  /** Not a file name (a track, a tag): only emptiness and length are checked. */
  free?: boolean;
  /** Longest allowed. */
  max?: number;
}

/** "name" -> "name (2)", "name (2)" -> "name (3)", the first one not in `taken`; a file's extension stays last. */
export function offerName(name: string, taken: Iterable<string>): string {
  const used = new Set([...taken].map((t) => t.toLowerCase()));
  const dot = name.lastIndexOf(".");
  const [stem, ext] = dot > 0 && dot > name.length - 8 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  const m = /^(.*) \((\d+)\)$/.exec(stem);
  const base = m ? m[1] : stem;
  for (let n = m ? Number(m[2]) + 1 : 2; n < 10000; n++) {
    const c = `${base} (${n})${ext}`;
    if (!used.has(c.toLowerCase())) return c;
  }
  return name;
}

/** The trimmed name when it is fine, else why not (said beside the box). */
export function checkName(text: string, rules: NameRules = {}): Parsed<string> {
  const name = text.trim();
  const max = rules.max ?? NAME_MAX;
  if (!name) return { ok: false, why: "The name can't be empty." };
  if (name.length > max) return { ok: false, why: `Too long: ${name.length} characters, at most ${max}.` };
  const bad = rules.free ? null : ILLEGAL.exec(name);
  if (bad) return { ok: false, why: `A name can't contain ${bad[0] < " " ? "a control character" : `"${bad[0]}"`}.` };
  if (!rules.free && /[. ]$/.test(name)) return { ok: false, why: "A name can't end with a dot or a space." };
  if (!rules.free && RESERVED.test(name.replace(/\..*$/, ""))) return { ok: false, why: `"${name}" is a name Windows keeps for itself.` };
  const same = (a: string) => a.toLowerCase() === name.toLowerCase();
  if (rules.taken && !(rules.current !== undefined && same(rules.current))) {
    for (const t of rules.taken) {
      if (same(t)) return { ok: false, why: `"${name}" is taken. Try "${offerName(name, rules.taken)}".` };
    }
  }
  return { ok: true, value: name };
}
