import { isTextField } from "../lib/keyFocus";
import { useEffect, useRef, useState } from "react";
import SnipHub, { type LiveHub as Live } from "./SnipHub";
import { isTauri, lastshot } from "../lib/bridge";
import { LIVE_CSS, startHubMouse, watchHubAreas } from "../lib/hubMouse";
import { lengthText } from "../lib/quality";
import { escClearsField } from "../lib/focusTrap";
import type { BarKeys, SnipOpen } from "../lib/types";
import { errSentence } from "../lib/errors";
import { openIntent } from "./snipMods";
import HubSelectList from "./HubSelectList";

/**
 * The live hub: the full hub's widgets drawn over the live screen (nothing
 * frozen, no picture behind it, a light dim). The picture is taken only when
 * one of its tools starts (Snip, Record an area, Copy text, Pick a colour),
 * which grows it into the layer over that picture.
 *
 * On the desktop (`keys.focus`) it is an ordinary focused page: its own
 * mouse, keys and typing; Esc, Tab (snip) and a click on the empty screen
 * work as in the layer.
 *
 * Over a full-screen game it never takes the focus, so the game never
 * notices it. The mouse comes through our own input window and, while it is
 * open, a mouse hook: a press on the hub's widgets is the hub's and never
 * reaches the game; a press anywhere else is the game's, and the hub stays
 * (lib/hubMouse.ts). Its keys are short-lived global ones (the hub key's
 * modifiers + 1..5 for the clip lengths, + P for a screenshot; Esc and the
 * hub key close it). Typing needs the focus, so fields say where to type.
 * Over a game its tools (Snip, Record an area, Copy text, Pick a colour)
 * grow it into the layer over the picture still without the focus (the game
 * would minimise, borderless too: Valorant): the same mouse and hook drive
 * the layer, and every press on the screen is the layer's while it is up.
 */
/** The wheel tip was hidden for good (only when the mouse hook could not be set). */
const WHEEL_TIP_KEY = "lastshot.liveHub.wheelTipHidden";

export default function LiveHub({ seq, keys, replay, onExpand }: { seq: number; keys: BarKeys; replay?: SnipOpen["replay"]; onExpand: (m: "shot" | "rec" | "text" | "colour" | "free" | "live") => void }) {
  const onExpandRef = useRef(onExpand);
  onExpandRef.current = onExpand;
  const [note, setNote] = useState<string | null>(null);
  const [tip, setTip] = useState<{ text: string; x: number; y: number } | null>(null);
  const [list, setList] = useState<HTMLSelectElement | null>(null);
  const [size, setSize] = useState(() => ({ w: window.innerWidth, h: window.innerHeight }));
  const focus = !!keys.focus;
  const [wheelTip, setWheelTip] = useState(() => {
    if (focus) return false;
    try {
      return keys.wheel === false && localStorage.getItem(WHEEL_TIP_KEY) !== "1";
    } catch {
      return keys.wheel === false;
    }
  });
  useEffect(() => {
    let alive = true;
    const offNote = lastshot.onBarNote((t) => alive && setNote(t));
    const onResize = () => setSize({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener("resize", onResize);
    if (focus) {
      // The desktop: a focused page with its own mouse and keys. Esc closes
      // an open popover first, then the hub; Tab snips.
      const onKey = (e: KeyboardEvent) => {
        if (e.key === "Escape" && !e.altKey && !e.ctrlKey) {
          // The hub search holding text clears first (its own handler); every other control lets Esc close a layer.
          if (escClearsField(e.target as HTMLInputElement | null)) return;
          e.preventDefault();
          e.stopPropagation();
          if (document.querySelector("[data-esc-layer]")) window.dispatchEvent(new Event("lastshot-hub-esc"));
          else void lastshot.snipCancel().catch(() => undefined);
        } else if (e.key === "Tab" && !e.ctrlKey && !e.altKey && !e.shiftKey) {
          const t = e.target as HTMLElement | null;
          if (isTextField(t)) return;
          // With the hub Settings open, Tab is the browser's own (next control): a Tab after Enter in a box must not take the screenshot and close Settings.
          if (document.querySelector("[data-testid=hub-settings]")) return;
          e.preventDefault();
          onExpandRef.current("shot");
        }
      };
      window.addEventListener("keydown", onKey, true);
      requestAnimationFrame(() => requestAnimationFrame(() => alive && void (isTauri() ? lastshot.snipShown(seq) : Promise.resolve()).catch(() => undefined)));
      return () => {
        alive = false;
        window.removeEventListener("keydown", onKey, true);
        window.removeEventListener("resize", onResize);
        void offNote.then((f) => f());
      };
    }
    const mouse = startHubMouse({
      onTip: (t) => alive && setTip(t),
      onNeedsTyping: () => alive && setNote("Typing needs Lastshot in front, and the game would lose that. Take a screenshot or open Lastshot's window to type."),
      onSelect: (el) => alive && setList(el),
    });
    // Esc is the hub's own key (it has no focus): an open popover closes
    // first, then the hub. The answer must come within 700 ms, or the hub
    // closes on its own (a stuck page never keeps Esc).
    const offEsc = lastshot.onHubEsc(() => {
      if (!alive) return;
      if (document.querySelector("[data-esc-layer]")) {
        window.dispatchEvent(new Event("lastshot-hub-esc"));
        void lastshot.snipLive("kept").catch(() => undefined);
      } else void lastshot.snipLive("close").catch(() => void lastshot.snipCancel().catch(() => undefined));
    });
    // Where the widgets are, so a press there is the hub's and never the
    // game's (and one anywhere else is the game's).
    const areas = watchHubAreas((a) => lastshot.snipLiveAreas(a));
    // Shown (and its input window put over it) only once the page listens
    // for the mouse and Esc and the areas are in: the first click and hover
    // are never lost, and never reach the game.
    // A listen that failed: no hub that cannot be clicked or closed.
    void Promise.all([mouse.ready, offEsc, areas.ready])
      .then(() =>
        requestAnimationFrame(() => requestAnimationFrame(() => alive && void (isTauri() ? lastshot.snipShown(seq) : Promise.resolve()).catch(() => undefined))),
      )
      .catch(() => void lastshot.snipCancel().catch(() => undefined));
    return () => {
      alive = false;
      mouse.stop();
      areas.stop();
      window.removeEventListener("resize", onResize);
      void offNote.then((f) => f());
      void offEsc.then((f) => f());
    };
  }, [seq, focus]);
  const buffer = replay?.buffer_seconds ?? 60;
  const live: Live = {
    mods: keys.mods,
    lengths: keys.lengths,
    shotKey: keys.shot,
    closeKey: keys.close,
    missing: keys.missing ?? [],
    buffer,
    kept: Math.min(buffer, replay?.buffered_seconds ?? buffer),
    replayOn: !!replay?.on,
    clip: (s) => lastshot.saveInstantReplay(s ?? undefined, "hub").then((c) => `Saved the last ${lengthText(Math.round(c.duration_seconds))} to Clips`),
    shot: () => void lastshot.snipLive("shot").catch((e) => setNote(errSentence(e))),
    focus,
    // The tools run over the game without the focus (the hub's mouse drives them).
    toolsOff: null,
  };
  const close = () => void lastshot.snipLive("close").catch(() => void lastshot.snipCancel().catch(() => undefined));
  return (
    <div className="live-hub fixed inset-0 select-none" data-testid="live-hub" data-no-keys={focus ? undefined : ""}>
      <style>{LIVE_CSS}</style>
      <SnipHub
        live={live}
        note={note}
        work={{ x: 0, y: 0, w: size.w, h: size.h }}
        keys={{ hub: keys.close }}
        onBack={() => onExpand("shot")}
        onClose={close}
        onAction={(a) => {
          if (a === "snip") onExpand("shot");
          else if (a === "last") {
            openIntent.last = true;
            onExpand("shot");
          }
          else if (a === "rec-area") onExpand("rec");
          else if (a === "text") onExpand("text");
          else if (a === "colour") onExpand("colour");
          else if (a === "free") onExpand("free");
          else if (a === "live") onExpand("live");
          else if (a === "rec-screen") {
            const r = window.devicePixelRatio || 1;
            void lastshot.snipRecord({ x: 0, y: 0, w: Math.round(size.w * r), h: Math.round(size.h * r) }).catch((e) => setNote(errSentence(e)));
          } else if (focus) void lastshot.snipDraw().catch((e) => setNote(errSentence(e)));
          else setNote("Draw on screen needs the game out of full screen (it draws on the live screen).");
        }}
      />
      {wheelTip && (
        <div className="pointer-events-auto fixed bottom-3 left-1/2 z-[150] flex max-w-[560px] -translate-x-1/2 items-start gap-2 rounded-lg border border-amber-300/25 bg-[#1c1e25]/95 px-3 py-2 text-[11.5px] leading-snug text-white/85 shadow-xl" data-testid="live-hub-wheel-tip">
          <span>
            The wheel goes to the game, not the hub: Windows sends it to the focused window. To scroll here, turn on <b>Scroll inactive windows when I hover over them</b> in Windows Settings › Bluetooth &amp; devices › Mouse. The − and + buttons work either way.
          </span>
          <button
            type="button"
            title="Hide this tip"
            aria-label="Hide this tip"
            onClick={() => {
              setWheelTip(false);
              try {
                localStorage.setItem(WHEEL_TIP_KEY, "1");
              } catch {
                /* only this time */
              }
            }}
            className="grid h-5 w-5 shrink-0 place-items-center rounded text-white/55 hover:bg-white/10 hover:text-white"
          >
            ✕
          </button>
        </div>
      )}
      {list && <HubSelectList el={list} onClose={() => setList(null)} />}
      {tip && (
        <div
          className="pointer-events-none fixed z-[200] max-w-[320px] whitespace-pre-line rounded-md border border-white/10 bg-[#101116]/95 px-2 py-1 text-[11px] leading-snug text-white shadow-lg"
          style={{ left: Math.max(4, Math.min(tip.x + 14, size.w - 330)), top: Math.max(4, Math.min(tip.y + 20, size.h - 70)) }}
        >
          {tip.text}
        </div>
      )}
    </div>
  );
}
