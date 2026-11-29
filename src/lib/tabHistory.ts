/**
 * Back and forward for one tab, like a browser tab's history: every place
 * the tab shows (a folder, a clip, a settings section) is a step; going
 * somewhere new after going back drops the steps ahead.
 */
export interface TabHistory {
  list: string[];
  at: number;
}

const MAX = 50;

/** The tab now shows `loc`: a new step (unless it is where the tab already is). */
export function visit(h: TabHistory | undefined, loc: string): TabHistory {
  if (!h || !h.list.length) return { list: [loc], at: 0 };
  if (h.list[h.at] === loc) return h;
  const list = [...h.list.slice(0, h.at + 1), loc].slice(-MAX);
  return { list, at: list.length - 1 };
}

/** One step back (-1) or forward (1); null when there is none. */
export function step(h: TabHistory | undefined, dir: -1 | 1): { h: TabHistory; loc: string } | null {
  if (!h) return null;
  const at = h.at + dir;
  if (at < 0 || at >= h.list.length) return null;
  return { h: { list: h.list, at }, loc: h.list[at] };
}

/** Jumps to a step picked from the history menu. */
export function jump(h: TabHistory, at: number): { h: TabHistory; loc: string } | null {
  if (at < 0 || at >= h.list.length || at === h.at) return null;
  return { h: { list: h.list, at }, loc: h.list[at] };
}

/** The steps behind (-1, nearest first) or ahead (1) of where the tab is. */
export function around(h: TabHistory | undefined, dir: -1 | 1): { at: number; loc: string }[] {
  if (!h) return [];
  const out: { at: number; loc: string }[] = [];
  for (let i = h.at + dir; i >= 0 && i < h.list.length; i += dir) out.push({ at: i, loc: h.list[i] });
  return out;
}
