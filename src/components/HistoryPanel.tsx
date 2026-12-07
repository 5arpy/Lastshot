import { useEffect, useMemo, useRef, useState } from "react";
import { askText } from "../lib/textAsk";
import { getHistorySettings, onHistorySettings, setHistorySettings } from "../lib/history/settings";
import { allScopes, type Scope } from "../lib/history/scope";
import { ago, layoutTree } from "../lib/history/layout";
import { DOCK_DEFAULT, DOCK_MIN, dockWidth, describeStep, historyNotice, panel, stepScope, panelScope, useAnyScope, usePanel, useScopeVersion } from "../lib/history/panel";
import type { HistNode } from "../lib/history/tree";
import PopMenu, { type PopMenuItem } from "./PopMenu";
import { UndoSteps } from "./UndoSteps";
import { cn } from "../utils/cn";
import { useSyncExternalStore } from "react";
import { keyHint } from "../lib/shortcuts";
import { APP_SCOPE } from "../lib/appKeys";
import { Portal } from "../lib/layers";

const LANE = 14;
const ROW = 26;
const COLORS = ["var(--color-accent)", "#d97706", "#059669", "#db2777", "#7c3aed", "#0891b2", "#65a30d"];

/**
 * The history panel: every step of the scope you are in as a graph, with its
 * branches. Click a step to go there; right-click to name it. "Everything"
 * lists the steps of all scopes in time order. It docks beside the page (the
 * page narrows, nothing is covered; card T42) or floats where you put it,
 * folds to a small button, and remembers all three.
 *
 * Mount once per window (like ConfirmHost). `onSettings` opens the undo settings.
 * `place`: a window with a dock mounts it twice, `"dock"` in the row beside its
 * page and `"float"` over everything; each renders only its own form. A window
 * without a dock (the present window, the capture hub) omits it: it floats.
 */
export default function HistoryPanel({ onSettings, place }: { onSettings?: () => void; place?: "dock" | "float" }) {
  const p = usePanel();
  useAnyScope();
  if (!p.open) return null;
  const docked = !!place && p.docked && !p.folded;
  if (place === "dock") return docked ? <Card onSettings={onSettings} docked canDock /> : null;
  if (docked) return null;
  if (p.folded) return <FoldedButton />;
  return <Card onSettings={onSettings} docked={false} canDock={!!place} />;
}

/** The folded button sits above the viewer's seek bar and control row (about 76 px at the bottom), never on them. */
const FOLDED_SPOTS: Array<{ side: "left" | "right"; bottom: number }> = [
  { side: "left", bottom: 96 },
  { side: "right", bottom: 96 },
  { side: "left", bottom: 150 },
  { side: "right", bottom: 150 },
  { side: "left", bottom: 56 },
];
const FOCUSABLE = "button,input,select,textarea,a[href],[role=slider],[role=option],[role=menuitem],[role=tab]";

/**
 * Where the folded button covers no control (the viewer's seek bar and playlist, the editor's track list):
 * the spot it is on while that one stays free (it never hops while you work), else the first free corner.
 */
function freeSpot(self: HTMLElement, now: number): number {
  const w = self.offsetWidth || 32;
  const h = self.offsetHeight || 32;
  const others = [...document.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((e) => e !== self).map((e) => e.getBoundingClientRect()).filter((r) => r.width > 0 && r.height > 0);
  const free = (i: number) => {
    const sp = FOLDED_SPOTS[i];
    const x0 = sp.side === "left" ? 16 : window.innerWidth - 16 - w;
    const y0 = window.innerHeight - sp.bottom - h;
    return !others.some((r) => x0 < r.right && x0 + w > r.left && y0 < r.bottom && y0 + h > r.top);
  };
  if (free(now)) return now;
  for (let i = 0; i < FOLDED_SPOTS.length; i++) if (free(i)) return i;
  return 0;
}

/**
 * It looks for a free corner only when the layout changes (card T42, "no 0.7 s poll"): the window's size,
 * a pane's size (a side panel opens, the dock comes or goes), a tab switch (a pane's `hidden`), a layer or
 * panel mounted. Playback (style and text updates) never wakes it; a burst of changes is one look a frame later.
 */
function FoldedButton() {
  const ref = useRef<HTMLButtonElement>(null);
  const [spot, setSpot] = useState(0);
  const spotRef = useRef(0);
  useEffect(() => {
    let raf = 0;
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => soon());
    const look = () => {
      raf = 0;
      if (!ref.current) return;
      document.querySelectorAll("main, [data-pane]").forEach((el) => ro?.observe(el)); // a pane opened since: watch its size too
      const next = freeSpot(ref.current, spotRef.current);
      if (next !== spotRef.current) setSpot((spotRef.current = next));
    };
    const soon = () => void (raf ||= requestAnimationFrame(look));
    look();
    window.addEventListener("resize", soon);
    const mo = new MutationObserver(soon);
    mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden", "open", "aria-expanded", "data-docked"] });
    return () => {
      if (raf) cancelAnimationFrame(raf);
      window.removeEventListener("resize", soon);
      ro?.disconnect();
      mo.disconnect();
    };
  }, []);
  const sp = FOLDED_SPOTS[spot];
  return (
    <Portal>
<button
      ref={ref}
      type="button"
      onClick={() => panel.set({ folded: false })}
      title={`History (${keyHint(APP_SCOPE, "history-panel") || "no key"}): click to open`}
      aria-label="Open the history panel"
      data-testid="history-folded"
      style={{ [sp.side]: 16, bottom: sp.bottom }}
      className="fixed z-[800] flex h-8 w-8 items-center justify-center rounded-full border border-line-3 bg-surface-2 text-ink-2 shadow-lg outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-accent"
    >
      <TreeIcon />
    </button>
</Portal>
  );
}

const TreeIcon = () => (
  <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
    <circle cx="4" cy="3" r="1.6" />
    <circle cx="4" cy="13" r="1.6" />
    <circle cx="12" cy="8" r="1.6" />
    <path d="M4 4.6v6.8M4 8h6.4" />
  </svg>
);

function Card({ onSettings, docked, canDock }: { onSettings?: () => void; docked: boolean; canDock: boolean }) {
  const p = usePanel();
  // The dock's width follows the window (never more than 45 % of it): look again when the window changes.
  const [, setWin] = useState(0);
  useEffect(() => {
    if (!docked) return;
    const on = () => setWin(window.innerWidth);
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, [docked]);
  const dockW = dockWidth(p.dockW);
  // Under 400 px (a dock, a small window) "This tab | Everything" takes a row of its own, so the buttons are never cut.
  const narrow = (docked ? dockW : Math.min(p.w, window.innerWidth - 16)) < 400;
  // What sits fixed at the window's right edge (the toast stack) moves left of the dock: var(--history-dock).
  useEffect(() => {
    if (!docked) return;
    const root = document.documentElement.style;
    root.setProperty("--history-dock", `${dockW}px`);
    return () => void root.removeProperty("--history-dock");
  }, [docked, dockW]);
  const settings = useSyncExternalStore(onHistorySettings, getHistorySettings, getHistorySettings);
  const scope = panelScope(p);
  const scopes = allScopes();
  const drag = useRef<{ x: number; y: number; r: number; b: number } | null>(null);
  const [status, setStatus] = useState("");

  const say = (text: string, tone: "info" | "warn" = "info") => {
    setStatus(text);
    historyNotice(text, tone);
  };

  const onDown = (e: React.PointerEvent) => {
    if (docked || (e.target as HTMLElement).closest("button,select,input")) return;
    drag.current = { x: e.clientX, y: e.clientY, r: p.right, b: p.bottom };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };
  const onMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const right = Math.min(Math.max(0, d.r - (e.clientX - d.x)), Math.max(0, window.innerWidth - 120));
    const bottom = Math.min(Math.max(0, d.b - (e.clientY - d.y)), Math.max(0, window.innerHeight - 80));
    panel.set({ right, bottom });
  };
  const onUp = () => (drag.current = null);

  const panelEl = (
    <div
      role="region"
      aria-label="History"
      data-testid="history-panel"
      data-docked={docked}
      style={docked ? { width: dockW } : { right: p.right, bottom: p.bottom, width: Math.min(p.w, window.innerWidth - 16), height: Math.min(p.h, window.innerHeight - 16) }}
      onMouseDown={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          panel.close();
        }
      }}
      className={cn(
        "flex flex-col overflow-hidden bg-surface-2 text-[12px] text-ink",
        docked ? "relative z-10 h-full shrink-0 border-l border-line-3 pl-1.5" : "fixed z-[800] rounded-lg border border-line-3 shadow-2xl",
      )}
    >
      {docked && <DockEdge w={dockW} />}
      <div onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} className={cn("flex items-center gap-1.5 border-b border-line px-2 py-1.5 select-none", narrow && "flex-wrap gap-y-1.5", !docked && "cursor-move")}>
        <span className="text-ink-3">
          <TreeIcon />
        </span>
        <span className="font-semibold">History</span>
        <div className={cn("flex rounded-md border border-line-3 text-[11px]", narrow ? "order-last" : "ml-1")} role="tablist" aria-label="What to show">
          {(["tab", "all"] as const).map((v) => (
            <button
              key={v}
              type="button"
              role="tab"
              aria-selected={p.view === v}
              onClick={() => panel.set({ view: v })}
              className={cn("whitespace-nowrap px-2 py-0.5 outline-none first:rounded-l-md last:rounded-r-md focus-visible:ring-2 focus-visible:ring-accent", p.view === v ? "bg-accent text-white" : "text-ink-3 hover:text-ink")}
            >
              {v === "tab" ? "This tab" : "Everything"}
            </button>
          ))}
        </div>
        <span className="flex-1" />
        <button
          type="button"
          title={settings.mode === "tree" ? "Tree: every branch is kept. Click for a plain line (nothing is lost)." : "Line: only the current path shows. Click to show every branch."}
          onClick={() => setHistorySettings({ mode: settings.mode === "tree" ? "linear" : "tree" })}
          className="rounded px-1.5 py-0.5 text-[11px] text-ink-3 outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-accent"
          data-testid="history-mode"
        >
          {settings.mode === "tree" ? "Tree" : "Line"}
        </button>
        {onSettings && (
          <button type="button" title="Undo settings" aria-label="Undo settings" onClick={onSettings} className="rounded px-1 text-ink-3 outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-accent">
            ⚙
          </button>
        )}
        {canDock && (
          <button
            type="button"
            title={docked ? "Float: a free card over the page that you can move" : "Dock beside the page: the page narrows, nothing is covered"}
            onClick={() => panel.set({ docked: !docked })}
            className="rounded px-1.5 py-0.5 text-[11px] text-ink-3 outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-accent"
            data-testid="history-dock"
            data-nav="layout" /* it changes the surface itself (the page's width): a guard's live click must not judge the rest after it */
          >
            {docked ? "Float" : "Dock"}
          </button>
        )}
        <button type="button" title="Fold to a small button (the key opens it again)" aria-label="Fold" data-nav="layout" onClick={() => panel.set({ folded: true })} className="rounded px-1 text-ink-3 outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-accent">
          –
        </button>
        <button type="button" title="Close" aria-label="Close" onClick={() => panel.close()} className="rounded px-1 text-ink-3 outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-accent">
          ✕
        </button>
      </div>
      {p.view === "all" ? (
        <Everything say={say} />
      ) : scope ? (
        <>
          {scopes.length > 1 && (
            <div className="flex items-center gap-1.5 border-b border-line px-2 py-1">
              <span className="text-ink-4">Showing</span>
              <select
                aria-label="Which history"
                value={scope.id}
                onChange={(e) => panel.set({ pin: e.target.value })}
                className="min-w-0 flex-1 rounded border border-line-3 bg-app px-1 py-0.5 text-[11px] outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                {scopes.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.group === s.title ? s.title : `${s.group}: ${s.title}`}
                  </option>
                ))}
              </select>
              {p.pin && (
                <button type="button" onClick={() => panel.set({ pin: null })} className="text-[11px] text-ink-3 hover:text-ink" title="Follow the tab you are in again">
                  Follow tab
                </button>
              )}
            </div>
          )}
          <ScopeView scope={scope} say={say} />
        </>
      ) : (
        <p className="p-4 text-ink-3">Nothing to undo here yet. Every change you make in a tab shows up as a step you can go back to.</p>
      )}
      <div className="flex items-center gap-2 border-t border-line px-2 py-1 text-[11px] text-ink-4" aria-live="polite" data-testid="history-status">
        <span className="min-w-0 flex-1 truncate">{status || (settings.mode === "tree" ? "Click a step to go there. Right-click to name it." : "Line mode: branches are saved but hidden.")}</span>
      </div>
    </div>
  );
  // Docked it is part of the page; floating it is drawn at the top of the page like every panel.
  return docked ? panelEl : <Portal>{panelEl}</Portal>;
}

/** The dock's left edge: drag it, or arrow keys (16 px a press, Home / End the narrowest / widest); a double-click puts the default width back. Remembered. */
function DockEdge({ w }: { w: number }) {
  const drag = useRef<{ x: number; w: number } | null>(null);
  const setW = (n: number) => panel.set({ dockW: dockWidth(n) });
  const max = dockWidth(Infinity);
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="History width"
      aria-valuenow={w}
      aria-valuemin={Math.min(DOCK_MIN, max)}
      aria-valuemax={max}
      tabIndex={0}
      title="Drag to change the width (arrow keys too; double-click: default)"
      data-testid="history-dock-edge"
      onPointerDown={(e) => {
        drag.current = { x: e.clientX, w };
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => drag.current && setW(drag.current.w - (e.clientX - drag.current.x))}
      onPointerUp={() => (drag.current = null)}
      onPointerCancel={() => (drag.current = null)}
      onDoubleClick={() => setW(DOCK_DEFAULT)}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 64 : 16;
        const to = e.key === "ArrowLeft" ? w + step : e.key === "ArrowRight" ? w - step : e.key === "Home" ? DOCK_MIN : e.key === "End" ? max : null;
        if (to == null) return;
        e.preventDefault();
        e.stopPropagation();
        setW(to);
      }}
      className="absolute inset-y-0 left-0 z-10 w-1.5 cursor-col-resize outline-none hover:bg-accent/40 focus-visible:bg-accent"
    />
  );
}

function ScopeView({ scope, say }: { scope: Scope<unknown>; say: (t: string, tone?: "info" | "warn") => void }) {
  useScopeVersion(scope);
  const t = scope.tree;
  const g = useMemo(() => layoutTree(t), [scope.version, t, getHistorySettings().mode]); // eslint-disable-line react-hooks/exhaustive-deps
  const [menu, setMenu] = useState<{ at: { x: number; y: number }; id: number } | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const fork = t.forkInfo();
  const now = Date.now();
  const busy = scope.busy;

  const go = async (run: () => Promise<import("../lib/history/scope").StepResult>, verb: "Undo" | "Redo" | "Go to", none: string) => {
    const r = await run();
    const d = describeStep(verb, r, none);
    say(d.text, d.tone);
  };

  // Keep the current step in view.
  useEffect(() => {
    listRef.current?.querySelector('[aria-current="step"]')?.scrollIntoView({ block: "nearest" });
  }, [t.current, scope.version]);

  const nameIt = async (id: number) => {
    const n = t.node(id);
    if (!n) return;
    const v = await askText({ title: n.name ? "Rename this state" : "Name this state", ok: "Save", value: n.name ?? n.label, placeholder: "Before the colour pass", rules: { free: true } });
    if (v === null) return;
    if (id === 0 && !t.node(0)!.name) scope.rename(0, v);
    else scope.rename(id, v);
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
    const k = e.key;
    if (k === "ArrowUp") void stepScope(scope, "redo");
    else if (k === "ArrowDown") void stepScope(scope, "undo");
    else if (k === "ArrowLeft") void go(() => scope.switchBranch(-1), "Go to", "There is only one branch here");
    else if (k === "ArrowRight") void go(() => scope.switchBranch(1), "Go to", "There is only one branch here");
    else if (k === "Home") void go(() => scope.jump(t.root), "Go to", "");
    else if (k === "n" || k === "N" || k === "F2") void nameIt(t.current);
    else return;
    e.preventDefault();
    e.stopPropagation();
  };

  const height = g.rows.length * ROW;
  const graphW = Math.max(1, g.lanes) * LANE + 8;
  const x = (lane: number) => 8 + lane * LANE;
  const y = (row: number) => row * ROW + ROW / 2;
  const colour = (lane: number) => COLORS[lane % COLORS.length];

  return (
    <>
      <div className="flex flex-wrap items-center gap-1 border-b border-line px-2 py-1">
        <Tool label="Undo" title={t.undoLabel ? `Undo: ${t.undoLabel}` : "Nothing to undo"} disabled={!scope.canUndo || busy} onClick={() => void stepScope(scope, "undo")} testid="history-undo" />
        <UndoSteps scope={scope} testid="history-undo-steps" />
        <Tool label="Redo" title={t.redoLabel ? `Redo: ${t.redoLabel}` : "Nothing to redo"} disabled={!scope.canRedo || busy} onClick={() => void stepScope(scope, "redo")} testid="history-redo" />
        <span className="mx-1 h-4 w-px bg-line" />
        <Tool label="◀ Branch" title="Go to the previous branch" disabled={!fork || busy} onClick={() => go(() => scope.switchBranch(-1), "Go to", "")} testid="history-branch-prev" />
        <Tool label="Branch ▶" title="Go to the next branch" disabled={!fork || busy} onClick={() => go(() => scope.switchBranch(1), "Go to", "")} testid="history-branch-next" />
        {fork && (
          <span className="text-ink-4" title="Where this path left another one">
            {fork.index + 1} of {fork.count}
          </span>
        )}
        <span className="flex-1" />
        <Tool label="Name this state" title="Give this state a name so it is easy to come back to; named states are never forgotten" disabled={busy} onClick={() => void nameIt(t.current)} testid="history-name" />
      </div>
      <div ref={listRef} tabIndex={0} onKeyDown={onKey} aria-label="History steps. Up and Down step, Left and Right switch branch, N names." className="relative min-h-0 flex-1 overflow-y-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent">
        <div className="relative" style={{ height }}>
          <svg className="pointer-events-none absolute left-0 top-0" width={graphW} height={height} aria-hidden="true">
            {g.edges.map((e) => {
              const a = g.byId.get(e.from)!;
              const b = g.byId.get(e.to)!;
              const ax = x(a.lane);
              const bx = x(b.lane);
              const d = a.lane === b.lane ? `M${ax} ${y(a.row)}V${y(b.row)}` : b.row - a.row > 1 ? `M${ax} ${y(a.row)}V${y(b.row) - ROW}L${bx} ${y(b.row)}` : `M${ax} ${y(a.row)}L${bx} ${y(b.row)}`;
              const hot = t.onPath(e.from) && t.onPath(e.to);
              return <path key={e.from} d={d} fill="none" stroke={colour(a.lane)} strokeWidth={hot ? 2 : 1.4} opacity={hot ? 1 : 0.55} />;
            })}
            {g.rows.map((r) => {
              const n = t.node(r.id)!;
              const cur = r.id === t.current;
              return (
                <g key={r.id}>
                  {cur && <circle cx={x(r.lane)} cy={y(r.row)} r={8} fill={colour(r.lane)} opacity={0.18} />}
                  <circle cx={x(r.lane)} cy={y(r.row)} r={n.name ? 5.5 : 4} fill={cur || n.name ? colour(r.lane) : "var(--color-surface-2)"} stroke={colour(r.lane)} strokeWidth={1.6} opacity={n.kind === "irreversible" ? 0.5 : 1} />
                </g>
              );
            })}
          </svg>
          {g.rows.map((r) => {
            const n = t.node(r.id)!;
            const cur = r.id === t.current;
            const applied = t.onPath(r.id);
            return (
              <div
                key={r.id}
                role="button"
                tabIndex={-1}
                aria-current={cur ? "step" : undefined}
                data-testid="history-row"
                data-node={r.id}
                title={`${n.label}\n${new Date(n.time).toLocaleString()}${n.why ? `\nCannot be undone now: ${n.why}` : ""}${n.kind === "irreversible" ? "\nCannot be undone" : ""}`}
                onClick={() => go(() => scope.jump(r.id), "Go to", "")}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setMenu({ at: { x: e.clientX, y: e.clientY }, id: r.id });
                }}
                style={{ top: r.row * ROW, height: ROW, paddingLeft: graphW + 4 }}
                className={cn("absolute inset-x-0 flex cursor-pointer items-center gap-1.5 pr-2", cur ? "bg-accent-wash font-semibold" : "hover:bg-surface-4", !applied && "text-ink-4", n.kind === "irreversible" && "italic opacity-70")}
              >
                <span className="min-w-0 flex-1 truncate">
                  {n.name && <span className="mr-1 rounded bg-accent px-1 text-[10px] font-normal text-white">{n.name}</span>}
                  {n.kind === "external" && <span className="mr-1 text-ink-4">↯</span>}
                  {n.label}
                  {n.restored && <span className="ml-1 text-[10px] font-normal text-ink-5">earlier session</span>}
                  {n.why && <span className="ml-1 text-[10px] font-normal text-warn">{n.kind === "irreversible" ? "cannot be undone" : "does not fit now"}</span>}
                </span>
                <span className="shrink-0 text-[10px] font-normal text-ink-4">{ago(n.time, now)}</span>
              </div>
            );
          })}
        </div>
      </div>
      <div className="flex items-center gap-2 border-t border-line px-2 py-1 text-[11px] text-ink-4">
        <span>
          {t.count} {t.count === 1 ? "step" : "steps"} · {formatKb(t.bytes)}
        </span>
        {t.forgotten > 0 && <span title="Older steps were let go to stay inside the limits in the undo settings">{t.forgotten} older forgotten</span>}
        {scope.restoredFromSession && <span>kept from last time</span>}
      </div>
      {menu && (
        <PopMenu
          at={menu.at}
          onClose={() => setMenu(null)}
          items={nodeMenu(scope, menu.id, { go: (id) => void go(() => scope.jump(id), "Go to", ""), name: (id) => void nameIt(id), tipOf: (id) => void go(() => scope.jump(t.tip(id)), "Go to", "") })}
        />
      )}
    </>
  );
}

function nodeMenu(scope: Scope<unknown>, id: number, f: { go: (id: number) => void; name: (id: number) => void; tipOf: (id: number) => void }): PopMenuItem[] {
  const n: HistNode<unknown> | undefined = scope.tree.node(id);
  if (!n) return [];
  const items: PopMenuItem[] = [{ label: "Go to this state", run: () => f.go(id) }];
  if (n.children.length) items.push({ label: "Go to the end of this branch", run: () => f.tipOf(id) });
  items.push("-", { label: n.name ? "Rename…" : "Name this state…", run: () => f.name(id) });
  if (n.name) items.push({ label: "Remove the name", run: () => scope.rename(id, "") });
  return items;
}

function Tool({ label, onClick, disabled, title, testid }: { label: string; onClick: () => void; disabled?: boolean; title?: string; testid?: string }) {
  return (
    <button
      type="button"
      title={title ?? label}
      disabled={disabled}
      onClick={onClick}
      data-testid={testid}
      className="rounded border border-line-3 bg-surface-3 px-1.5 py-0.5 text-[11px] text-ink-2 outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-40"
    >
      {label}
    </button>
  );
}

const formatKb = (b: number) => (b < 1024 ? `${b} B` : b < 1024 * 1024 ? `${Math.round(b / 1024)} KB` : `${(b / 1048576).toFixed(1)} MB`);

/** Every scope's steps in the order they happened. */
function Everything({ say }: { say: (t: string, tone?: "info" | "warn") => void }) {
  useAnyScope();
  const now = Date.now();
  const rows: { s: Scope<unknown>; n: HistNode<unknown> }[] = [];
  for (const s of allScopes()) for (const n of s.tree.nodes.values()) if (n.id !== 0) rows.push({ s, n });
  rows.sort((a, b) => b.n.time - a.n.time || b.n.id - a.n.id);
  const shown = rows.slice(0, 300);
  return (
    <div className="min-h-0 flex-1 overflow-y-auto" data-testid="history-everything">
      {!shown.length && <p className="p-4 text-ink-3">No changes yet.</p>}
      {shown.map(({ s, n }) => {
        const applied = s.tree.onPath(n.id);
        return (
          <div
            key={`${s.id}:${n.id}`}
            role="button"
            tabIndex={0}
            data-testid="history-all-row"
            title={`${n.label}\n${new Date(n.time).toLocaleString()}`}
            onClick={async () => {
              const r = await s.jump(n.id);
              const d = describeStep("Go to", r, "");
              if (d.text) say(d.text, d.tone);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") (e.currentTarget as HTMLElement).click();
            }}
            className={cn("flex cursor-pointer items-center gap-1.5 border-b border-line/50 px-2 py-1 outline-none hover:bg-surface-4 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent", !applied && "text-ink-4", n.id === s.tree.current && "bg-accent-wash font-semibold")}
          >
            <span className="shrink-0 rounded bg-surface-4 px-1 text-[10px] text-ink-3">{s.group}</span>
            <span className="min-w-0 flex-1 truncate">
              {n.name && <b className="mr-1">{n.name}</b>}
              {n.label}
            </span>
            <span className="shrink-0 text-[10px] text-ink-4">{ago(n.time, now)}</span>
          </div>
        );
      })}
    </div>
  );
}
