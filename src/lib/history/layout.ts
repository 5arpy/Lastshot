/**
 * Where each node goes in the history graph (pure, so it can be tested).
 * Newest on top. The path to the current node is the first lane; every other
 * branch gets a lane of its own, where it starts.
 */
import type { HistoryTree } from "./tree";

export interface GraphRow {
  id: number;
  lane: number;
  row: number;
}
export interface GraphEdge {
  from: number;
  to: number;
}
export interface Graph {
  rows: GraphRow[];
  edges: GraphEdge[];
  lanes: number;
  byId: Map<number, GraphRow>;
}

export function layoutTree<S>(t: HistoryTree<S>): Graph {
  // The nodes shown (linear mode: only the current path's line).
  const shown: number[] = [];
  const walk = (id: number) => {
    shown.push(id);
    for (const c of t.visibleChildren(id)) walk(c);
  };
  walk(t.root);
  const inView = new Set(shown);
  const onPath = new Set(t.pathTo(t.current));
  const lane = new Map<number, number>();
  let lanes = 1;
  lane.set(t.root, 0);
  // Iterative so a 2000-step chain cannot overflow the stack.
  const stack = [t.root];
  while (stack.length) {
    const id = stack.pop()!;
    const kids = t.visibleChildren(id).filter((c) => inView.has(c));
    if (!kids.length) continue;
    const n = t.node(id)!;
    const keep = kids.find((c) => onPath.has(c)) ?? (n.follow !== null && kids.includes(n.follow) ? n.follow : kids[kids.length - 1]);
    for (const c of kids) {
      if (c === keep) lane.set(c, lane.get(id)!);
      else lane.set(c, lanes++);
      stack.push(c);
    }
  }
  const ids = [...inView].sort((a, b) => b - a);
  const rows: GraphRow[] = ids.map((id, row) => ({ id, lane: lane.get(id) ?? 0, row }));
  const byId = new Map(rows.map((r) => [r.id, r]));
  const edges: GraphEdge[] = [];
  for (const id of ids) {
    const p = t.node(id)?.parent;
    if (p !== null && p !== undefined && byId.has(p)) edges.push({ from: id, to: p });
  }
  return { rows, edges, lanes, byId };
}

/** "just now", "3 min ago", "2 h ago", "yesterday", or a date. */
export function ago(time: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - time) / 1000));
  if (s < 10) return "just now";
  if (s < 60) return `${s} s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  if (d === 1) return "yesterday";
  if (d < 14) return `${d} days ago`;
  return new Date(time).toLocaleDateString();
}
