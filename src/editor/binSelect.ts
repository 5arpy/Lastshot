/** Selection rules of the media bin: click, Ctrl+click toggles, Shift+click takes the range. */

export interface BinSel {
  sel: string[];
  anchor: string | null;
}

export function clickSelect(order: string[], cur: BinSel, path: string, mods: { ctrl?: boolean; shift?: boolean }): BinSel {
  if (mods.shift && cur.anchor && order.includes(cur.anchor)) {
    const a = order.indexOf(cur.anchor);
    const b = order.indexOf(path);
    if (b < 0) return cur;
    const [lo, hi] = a < b ? [a, b] : [b, a];
    const range = order.slice(lo, hi + 1);
    // Ctrl+Shift adds the range to what is selected; Shift alone replaces it.
    return { sel: mods.ctrl ? [...new Set([...cur.sel, ...range])] : range, anchor: cur.anchor };
  }
  if (mods.ctrl) {
    const has = cur.sel.includes(path);
    return { sel: has ? cur.sel.filter((x) => x !== path) : [...cur.sel, path], anchor: path };
  }
  return { sel: [path], anchor: path };
}

/** The paths one drag, Enter or menu acts on: the selection when the card is in it, else just the card. */
export function actTargets(order: string[], sel: string[], path: string): string[] {
  if (!sel.includes(path)) return [path];
  return order.filter((x) => sel.includes(x));
}

/** The card an arrow key moves to in a grid with `cols` columns (stays put at an edge). */
export function arrowTarget(count: number, from: number, key: string, cols: number): number {
  if (count <= 0) return -1;
  if (from < 0) return 0;
  const step = key === "ArrowLeft" ? -1 : key === "ArrowRight" ? 1 : key === "ArrowUp" ? -cols : key === "ArrowDown" ? cols : 0;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  const to = from + step;
  return to < 0 || to >= count ? from : to;
}
