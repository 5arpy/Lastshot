/**
 * The column header of every Files+View list, with File Explorer's habits:
 * click a column to sort by it (again: the other way), drag a column to
 * move it, drag its right edge to resize (double-click the edge: fit the
 * widest name on screen), right-click for the column chooser and the list's
 * view options. Keyboard: Tab to a column, Enter sorts, Ctrl+Left / Right moves it.
 */
import { useRef, useState } from "react";
import { cn } from "../utils/cn";
import type { ColumnDef, SortSpec } from "./columns";

let fitCanvas: CanvasRenderingContext2D | null = null;
/** The width that shows the widest of these texts (and the column's label) in the list's font. */
export function fitWidth(
  texts: string[],
  el: Element | null,
  label = "",
): number {
  if (typeof document === "undefined") return 120;
  fitCanvas ??= document.createElement("canvas").getContext("2d");
  if (!fitCanvas) return 120;
  const cs = el ? getComputedStyle(el) : null;
  fitCanvas.font = `12px ${cs?.fontFamily || "sans-serif"}`;
  let w = fitCanvas.measureText(label).width + 18;
  for (const t of texts) if (t) w = Math.max(w, fitCanvas.measureText(t).width);
  return Math.ceil(w + 12);
}

export interface HeaderCol<T> {
  def: ColumnDef<T>;
  width: number;
  set?: boolean;
}

export interface ListHeaderProps<T> {
  cols: HeaderCol<T>[];
  template: string;
  minWidth: number;
  gap: number;
  pad: number;
  /** Extra room on the right (the list's scrollbar), so the columns line up with the rows. */
  endPad?: number;
  sort?: SortSpec | null;
  onSort?: (col: string) => void;
  onResize: (col: string, width: number, done: boolean) => void;
  /** Double-click on an edge: the width that fits the content (the list measures its rows). */
  onFit: (col: string) => void;
  onMove: (col: string, beforeId: string | null) => void;
  onMenu: (e: React.MouseEvent | { clientX: number; clientY: number }) => void;
  className?: string;
}

export default function ListHeader<T>(p: ListHeaderProps<T>) {
  const row = useRef<HTMLDivElement | null>(null);
  const [drag, setDrag] = useState<{
    id: string;
    x: number;
    before: string | null;
  } | null>(null);
  const resizing = useRef(false);

  /** Which column a pointer x falls before (for a column being moved). */
  const beforeAt = (x: number, moving: string): string | null => {
    const cells = Array.from(
      row.current?.querySelectorAll<HTMLElement>("[data-col]") ?? [],
    );
    for (const c of cells) {
      const r = c.getBoundingClientRect();
      if (x < r.left + r.width / 2)
        return c.dataset.col === moving ? null : (c.dataset.col ?? null);
    }
    return null;
  };

  const down = (e: React.PointerEvent, c: HeaderCol<T>) => {
    if (e.button !== 0 || resizing.current) return;
    const x0 = e.clientX;
    let moved = false;
    const mv = (ev: PointerEvent) => {
      if (c.def.fixed) return;
      if (!moved && Math.abs(ev.clientX - x0) < 6) return;
      moved = true;
      setDrag({
        id: c.def.id,
        x: ev.clientX,
        before: beforeAt(ev.clientX, c.def.id),
      });
    };
    const up = (ev: PointerEvent) => {
      window.removeEventListener("pointermove", mv);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      setDrag(null);
      if (moved) {
        const before = beforeAt(ev.clientX, c.def.id);
        // The name column stays first: nothing moves before it.
        const fixedId = p.cols.find((x) => x.def.fixed)?.def.id;
        p.onMove(
          c.def.id,
          before === fixedId ? (p.cols[1]?.def.id ?? null) : before,
        );
      } else if (ev.type === "pointerup" && c.def.sortValue && p.onSort)
        p.onSort(c.def.id);
    };
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };

  const edgeDown = (e: React.PointerEvent, c: HeaderCol<T>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    resizing.current = true;
    const x0 = e.clientX;
    const w0 = realWidth(e.currentTarget as HTMLElement, c);
    let last = w0;
    const mv = (ev: PointerEvent) => {
      last = w0 + ev.clientX - x0;
      p.onResize(c.def.id, last, false);
    };
    const up = () => {
      window.removeEventListener("pointermove", mv);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      p.onResize(c.def.id, last, true);
      window.setTimeout(() => (resizing.current = false), 0);
    };
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };

  const keyOn = (e: React.KeyboardEvent, c: HeaderCol<T>, i: number) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      if (c.def.sortValue) p.onSort?.(c.def.id);
    } else if (
      e.ctrlKey &&
      (e.key === "ArrowLeft" || e.key === "ArrowRight") &&
      !c.def.fixed
    ) {
      e.preventDefault();
      const ids = p.cols.map((x) => x.def.id);
      if (e.key === "ArrowLeft" && i > 1) p.onMove(c.def.id, ids[i - 1]);
      if (e.key === "ArrowRight" && i < ids.length - 1)
        p.onMove(c.def.id, ids[i + 2] ?? null);
    } else if (!e.ctrlKey && !e.altKey && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      // Left and Right walk along the headers.
      e.preventDefault();
      const cells = Array.from(row.current?.querySelectorAll<HTMLElement>("[role=columnheader]") ?? []);
      cells[Math.max(0, Math.min(cells.length - 1, i + (e.key === "ArrowLeft" ? -1 : 1)))]?.focus();
    } else if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
      e.preventDefault();
      const r = e.currentTarget.getBoundingClientRect();
      p.onMenu({ clientX: r.left + 8, clientY: r.bottom });
    }
  };

  return (
    <div
      className={cn(
        "sticky top-0 z-10 border-b border-line bg-surface",
        p.className,
      )}
      style={{ minWidth: p.minWidth }}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        p.onMenu(e);
      }}
      data-testid="fv-header"
    >
      <div
        ref={row}
        role="row"
        className="relative grid h-7 items-center text-[11px] font-medium text-ink-3"
        style={{
          gridTemplateColumns: p.template,
          columnGap: p.gap,
          paddingLeft: p.pad / 2,
          paddingRight: p.pad / 2 + (p.endPad ?? 0),
        }}
      >
        {p.cols.map((c, i) => {
          const sorted = p.sort?.col === c.def.id;
          return (
            <div
              key={c.def.id}
              role="columnheader"
              aria-sort={
                sorted ? (p.sort!.desc ? "descending" : "ascending") : "none"
              }
              tabIndex={0}
              data-col={c.def.id}
              className={cn(
                "relative flex h-full min-w-0 cursor-default select-none items-center gap-1 rounded-sm px-1 outline-none hover:bg-surface-2 hover:text-ink focus-visible:ring-1 focus-visible:ring-accent",
                c.def.align === "right" && "justify-end",
                drag?.id === c.def.id && "opacity-50",
                sorted && "text-ink-2",
              )}
              title={
                c.def.sortValue
                  ? `Sort by ${c.def.label.toLowerCase()} (drag or Ctrl+arrows to move, right-click for columns)`
                  : c.def.label
              }
              onPointerDown={(e) => down(e, c)}
              onKeyDown={(e) => keyOn(e, c, i)}
            >
              <span className="truncate">{c.def.label}</span>
              {sorted && (
                <svg
                  viewBox="0 0 10 10"
                  className="h-2.5 w-2.5 shrink-0 fill-current"
                  aria-hidden="true"
                >
                  {p.sort!.desc ? (
                    <path d="M1.5 3.5h7L5 7.5z" />
                  ) : (
                    <path d="M1.5 6.5h7L5 2.5z" />
                  )}
                </svg>
              )}
              <span
                role="separator"
                aria-orientation="vertical"
                aria-label={`Resize ${c.def.label}`}
                aria-valuenow={c.width}
                tabIndex={0}
                title="Drag to resize · double-click or Enter: fit · arrow keys: narrower / wider"
                className="absolute -right-[5px] top-0 z-10 h-full w-[9px] cursor-col-resize outline-none after:absolute after:left-1 after:top-1.5 after:h-4 after:w-px after:bg-line hover:after:bg-accent focus-visible:after:w-0.5 focus-visible:after:bg-accent"
                onPointerDown={(e) => edgeDown(e, c)}
                onKeyDown={(e) => {
                  const d = e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : 0;
                  if (d) p.onResize(c.def.id, realWidth(e.currentTarget as HTMLElement, c) + d * (e.shiftKey ? 40 : 10), true);
                  else if (e.key === "Enter") p.onFit(c.def.id);
                  else return;
                  e.preventDefault();
                  e.stopPropagation();
                }}
                onClick={(e) => e.stopPropagation()}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  p.onFit(c.def.id);
                }}
                data-testid="fv-col-edge"
              />
            </div>
          );
        })}
        {drag && <DropMark row={row.current} before={drag.before} />}
      </div>
    </div>
  );
}

/** The name column stretches (1fr) until it is set, so a drag or an arrow key starts from what is on screen, not from its minimum. */
function realWidth<T>(edge: HTMLElement, c: HeaderCol<T>): number {
  if (!c.def.fixed || c.set) return c.width;
  const w = edge.parentElement?.getBoundingClientRect().width;
  return w && w > c.width ? Math.round(w) : c.width;
}

function DropMark({
  row,
  before,
}: {
  row: HTMLDivElement | null;
  before: string | null;
}) {
  if (!row) return null;
  const rr = row.getBoundingClientRect();
  const cells = Array.from(row.querySelectorAll<HTMLElement>("[data-col]"));
  const target = before ? cells.find((c) => c.dataset.col === before) : null;
  const x = target
    ? target.getBoundingClientRect().left - rr.left - 3
    : (cells[cells.length - 1]?.getBoundingClientRect().right ?? rr.right) -
      rr.left +
      2;
  return (
    <span
      className="pointer-events-none absolute top-0 h-full w-0.5 bg-accent"
      style={{ left: x }}
      aria-hidden="true"
    />
  );
}
