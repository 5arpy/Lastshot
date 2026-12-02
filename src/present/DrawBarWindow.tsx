import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { isTauri, lastshot } from "../lib/bridge";
import { setShortcutOverrides } from "../lib/shortcuts";
import type { DrawBarInfo } from "../lib/types";
import DrawToolbar, { type DrawBarCmd, type DrawBarState, DRAW_BAR_START, ICON, svg } from "./DrawToolbar";

/**
 * The Draw on screen toolbar in a small window of its own ("drawbar").
 *
 * The drawing is part of recordings, replays and screenshots; its tools
 * are not: this window is left out of every capture. It shows what the
 * drawing window tells it and sends back what was clicked. The window is
 * exactly as big as the bar (plus an open menu), so it never covers
 * anything else; menus open downwards, or upwards when the bar is low on
 * its screen. Drag the grip to move it.
 */

/** Room around the bar for its shadow, CSS px. */
const PAD = 10;

/** In a plain browser (`?drawbar`): a stand-in so the layout can be looked at. */
const demoInfo = (): DrawBarInfo => ({ work: { x: 0, y: 0, w: window.innerWidth, h: window.innerHeight }, avoid: null });

export default function DrawBarWindow() {
  const [s, setS] = useState<DrawBarState>(DRAW_BAR_START);
  const [info, setInfo] = useState<DrawBarInfo | null>(null);
  const [low, setLow] = useState(false);
  const bar = useRef<HTMLDivElement | null>(null);
  const placed = useRef(false);
  const lowRef = useRef(false);
  lowRef.current = low;
  // The floating-bar contract (same store as every bar): collapsed to a tiny button, locked. The global bars key flips the first.
  const [flags, setFlags] = useState({ mini: false, locked: false });
  const press = useRef<{ x: number; y: number; dragging: boolean } | null>(null);
  const setFlag = (p: Partial<{ mini: boolean; locked: boolean }>) => {
    setFlags((f) => ({ ...f, ...p }));
    void window.__TAURI__?.core.invoke("float_flags", { kind: "draw", mini: p.mini ?? null, locked: p.locked ?? null }).catch(() => undefined);
  };
  useEffect(() => {
    const t = window.__TAURI__;
    if (!t) return;
    let alive = true;
    let off: (() => void) | undefined;
    void t.core.invoke<Record<string, { mini?: boolean; locked?: boolean }>>("float_places").then((m) => alive && setFlags({ mini: !!m?.draw?.mini, locked: !!m?.draw?.locked }), () => undefined);
    void t.event.listen<{ mini: boolean; locked: boolean }>("lastshot://draw-bar-flags", (e) => setFlags(e.payload)).then((u) => (alive ? (off = u) : u()));
    return () => {
      alive = false;
      off?.();
    };
  }, []);

  useEffect(() => {
    document.documentElement.style.background = "transparent";
    document.body.style.background = "transparent";
    if (!isTauri()) {
      setInfo(demoInfo());
      return;
    }
    let alive = true;
    void lastshot.getSettings().then((x) => setShortcutOverrides(x.shortcuts)).catch(() => undefined);
    void lastshot.drawBarInfo().then((i) => alive && setInfo(i)).catch(() => undefined);
    void lastshot.drawBarGetState().then((x) => alive && x && setS(x)).catch(() => undefined);
    const off = lastshot.onDrawBarState((x) => alive && setS(x));
    return () => {
      alive = false;
      void off.then((f) => f());
    };
  }, []);

  const act = useCallback((c: DrawBarCmd) => {
    // Which way a menu opens is decided when it opens: up when the bar sits low on its screen.
    if (c.t === "menu" && c.open) {
      const mid = window.screenY + window.outerHeight / 2;
      const scr = window.screen as Screen & { availTop?: number };
      setLow(mid > (scr.availTop ?? 0) + scr.availHeight * 0.55);
    }
    if (isTauri()) void lastshot.drawBarCmd(c);
    else if (c.t !== "menu") setS((cur) => demoApply(cur, c));
  }, []);

  // The window is as big as the bar and whatever hangs out of it (a menu).
  const fit = useCallback(() => {
    const el = bar.current;
    if (!el || !info) return;
    const d = window.devicePixelRatio || 1;
    const r = el.getBoundingClientRect();
    let top = r.top;
    let bottom = r.bottom;
    let right = r.right;
    el.querySelectorAll<HTMLElement>("[data-testid=draw-tools-menu], [data-testid=draw-colours], [data-testid=draw-widths], [data-testid=draw-menu]").forEach((m) => {
      const q = m.getBoundingClientRect();
      top = Math.min(top, q.top);
      bottom = Math.max(bottom, q.bottom);
      right = Math.max(right, q.right);
    });
    const w = Math.ceil((right - r.left + 2 * PAD) * d);
    const h = Math.ceil((bottom - top + 2 * PAD) * d);
    if (!isTauri()) return;
    if (!placed.current) {
      placed.current = true;
      // First time: centred at the top of its screen, or next to what a
      // recording occupies (above it, else below it), never on top of it.
      const { work, avoid } = info;
      const gap = Math.round(10 * d);
      let x = work.x + Math.round((work.w - w) / 2);
      let y = work.y + Math.round(4 * d);
      if (avoid) {
        x = Math.max(work.x, Math.min(work.x + work.w - w, avoid.x + Math.round((avoid.w - w) / 2)));
        const above = avoid.y - gap - h + Math.round(PAD * d);
        const below = avoid.y + avoid.h + gap - Math.round(PAD * d);
        if (above >= work.y) y = above;
        else if (below + h <= work.y + work.h) y = below;
      }
      void lastshot.drawBarPlace(x, y, w, h);
    } else {
      void lastshot.drawBarFit(w, h, lowRef.current);
    }
  }, [info]);
  useLayoutEffect(() => {
    fit();
  });
  useEffect(() => {
    const el = bar.current;
    if (!el) return;
    const ro = new ResizeObserver(() => fit());
    ro.observe(el);
    const mo = new MutationObserver(() => fit());
    mo.observe(el, { childList: true, subtree: true });
    return () => {
      ro.disconnect();
      mo.disconnect();
    };
  }, [fit]);

  // Keys pressed while this window has the focus belong to the drawing.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT")) return;
      if (e.key === "Control" || e.key === "Shift" || e.key === "Alt" || e.key === "Meta") return;
      e.preventDefault();
      if (isTauri()) void lastshot.drawBarCmd({ t: "key", key: e.key, code: e.code, ctrl: e.ctrlKey, shift: e.shiftKey, alt: e.altKey });
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  return (
    <div
      className="fixed inset-0 flex select-none overflow-hidden"
      style={{ padding: PAD, alignItems: low ? "flex-end" : "flex-start" }}
      onContextMenu={(e) => e.preventDefault()}
      data-testid="draw-bar-window"
    >
      <div
        ref={bar}
        className="relative flex w-max items-center gap-0.5 rounded-xl border border-white/10 bg-[#1c1e25]/95 p-1 text-[12px] text-white shadow-lg"
        data-testid="draw-bar"
      >
        {flags.mini ? (
          <button
            type="button"
            className="grid h-8 w-8 cursor-grab place-items-center rounded-lg text-white/80 hover:bg-white/10 hover:text-white"
            title="Show the drawing tools (click). Drag to move it. The Collapse bars key does it too."
            aria-label="Show the drawing tools"
            data-testid="draw-bar-tiny"
            onPointerDown={(e) => {
              if (e.button === 0) press.current = { x: e.clientX, y: e.clientY, dragging: false };
            }}
            onPointerMove={(e) => {
              const p = press.current;
              if (!p || p.dragging || flags.locked || Math.hypot(e.clientX - p.x, e.clientY - p.y) < 4) return;
              p.dragging = true;
              void lastshot.startDragging();
            }}
            onPointerUp={() => {
              const p = press.current;
              press.current = null;
              if (p && !p.dragging) setFlag({ mini: false });
            }}
          >
            <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.6" strokeLinecap="round">
              <path d="M2 5h12M2 8h12M2 11h12" />
            </svg>
          </button>
        ) : (
          <DrawToolbar
            s={s}
            act={act}
            low={low}
            grip={
              <div className="flex shrink-0 items-center">
                <div
                  {...(flags.locked ? {} : { "data-tauri-drag-region": true })}
                  className={`grid h-8 w-5 shrink-0 place-items-center text-white/40 ${flags.locked ? "cursor-default" : "cursor-grab active:cursor-grabbing"}`}
                  title={flags.locked ? "Locked: unlock it to move the bar" : "Drag to move the bar (remembered per screen)"}
                >
                  <span className="pointer-events-none">{svg(ICON.grip, "h-4 w-4 stroke-[2.5]")}</span>
                </div>
                <button type="button" className={`grid h-8 w-6 place-items-center ${flags.locked ? "text-[#8ea0ff]" : "text-white/40 hover:text-white"}`} title={flags.locked ? "Unlock the bar" : "Lock the bar where it is"} onClick={() => setFlag({ locked: !flags.locked })}>
                  <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-none stroke-current" strokeWidth="1.5" strokeLinecap="round">
                    <rect x="3.5" y="7" width="9" height="6.5" rx="1.3" />
                    <path d={flags.locked ? "M5.5 7V5a2.5 2.5 0 0 1 5 0v2" : "M5.5 7V5a2.5 2.5 0 0 1 4.9-.7"} />
                  </svg>
                </button>
                <button type="button" className="grid h-8 w-6 place-items-center text-white/40 hover:text-white" title="Collapse to a tiny button (the Collapse bars key does it too)" onClick={() => setFlag({ mini: true })}>
                  <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-none stroke-current" strokeWidth="1.5" strokeLinecap="round">
                    <path d="M4 8h8" />
                  </svg>
                </button>
              </div>
            }
          />
        )}
      </div>
    </div>
  );
}

/** Browser preview only: what a command does to the shown state. */
function demoApply(s: DrawBarState, c: DrawBarCmd): DrawBarState {
  switch (c.t) {
    case "tool":
      return { ...s, tool: c.id, mouse: false };
    case "colour":
      return { ...s, color: c.c };
    case "width":
      return { ...s, width: c.w };
    case "mouse":
      return { ...s, mouse: c.on };
    case "hidden":
      return { ...s, hidden: c.on };
    case "board":
      return { ...s, board: c.b };
    case "fade":
      return { ...s, fade: c.s };
    default:
      return s;
  }
}
