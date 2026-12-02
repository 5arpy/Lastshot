import { useEffect, useLayoutEffect, useRef, useState } from "react";
import SnipOverlay from "./SnipOverlay";
import HistoryPanel from "./HistoryPanel";
import TextAskHost from "./TextAskHost";
import SnipHub, { warmHub, type LiveHub as Live } from "./SnipHub";
import { warmSteps } from "../lib/warm";
import QuickBar, { type BarExpand } from "./QuickBar";
import LiveHub from "./LiveHub";
import ScrollCaptureBar from "./ScrollCaptureBar";
import { isTauri, lastshot } from "../lib/bridge";
import type { SnipOpen } from "../lib/types";

/**
 * The capture layer's window ("snip") is built once and kept hidden; its page
 * loads once and waits here. Each open mounts a fresh overlay (`key`), so no
 * state from the last snip is left over; a hide drops it again, leaving an
 * empty, transparent page that is safe to show at any moment.
 *
 * An open is either the quick bar (a small window over the live screen) or
 * the full layer over the frozen screen; the bar's Snip, Record and Hub grow
 * the same window into the layer, on the picture taken at the press.
 */
export default function SnipHost() {
  const [open, setOpen] = useState<SnipOpen | null>(() =>
    isTauri() ? null : { seq: 0, bar: new URLSearchParams(location.search).has("quickbar") },
  );
  /** A rehearsal asked (when, performance.now()): the hub renders once, unseen. */
  const [rehearse, setRehearse] = useState<number | null>(null);
  useEffect(() => {
    if (!isTauri()) return;
    // Nothing of the page may show before the frozen picture does.
    document.documentElement.style.background = "transparent";
    document.body.style.background = "transparent";
    let alive = true;
    const offs = [
      lastshot.onSnipOpen((o) => alive && setOpen(o)),
      lastshot.onSnipRehearse(() => alive && setRehearse(performance.now())),
      // Closed: drop the overlay, let the empty page paint, then the app
      // hides the window (the next open never shows this snip's last frame).
      lastshot.onSnipClosed((n) => {
        if (!alive) return;
        setOpen((cur) => (!n || cur?.seq === n ? null : cur));
        requestAnimationFrame(() => requestAnimationFrame(() => void lastshot.snipCleared(n).catch(() => undefined)));
      }),
    ];
    // A press while the page was still loading: that open is waiting.
    void Promise.all(offs)
      .then(() => lastshot.snipReady())
      .then((o) => {
        if (alive && o != null) setOpen(o);
        // Built ahead and waiting: warm what the first open reads, while the PC is idle.
        else if (alive) void warmSteps("hub", [warmHub]);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      for (const off of offs) void off.then((f) => f());
    };
  }, []);

  if (open == null) {
    if (rehearse == null) return null;
    return (
      <HubRehearsal
        key={rehearse}
        from={rehearse}
        onDone={(ms) => {
          setRehearse(null);
          void lastshot.snipRehearsed(ms).catch(() => undefined);
        }}
      />
    );
  }
  if (open.scroll) return <ScrollCaptureBar key={`scroll-${open.seq}`} seq={open.seq} manual={open.scroll.manual} />;
  if (open.bar) {
    const expand = (mode: BarExpand) => {
      const seq = open.seq;
      // The bar is gone from the page first (an empty, transparent frame),
      // then the window grows and the layer mounts on the press's picture.
      requestAnimationFrame(() =>
        void (isTauri() ? lastshot.snipExpand(mode) : Promise.resolve())
          .then(() => setOpen((cur) => (cur?.seq === seq ? { seq, bar: false } : cur)))
          .catch(() => void lastshot.snipCancel().catch(() => undefined)),
      );
    };
    // Over a full-screen game: the full hub over the live screen, without the focus.
    if (open.keys) return <LiveHub key={`live-${open.seq}`} seq={open.seq} keys={open.keys} replay={open.replay} onExpand={expand} />;
    return <QuickBar key={`bar-${open.seq}`} seq={open.seq} replay={open.replay} onExpand={expand} />;
  }
  return (
    <>
      <SnipOverlay key={open.seq} seq={open.seq} />
      <HistoryPanel />
      <TextAskHost />
    </>
  );
}

const noop = () => undefined;
const REHEARSAL_LIVE: Live = {
  mods: "",
  lengths: [],
  shotKey: null,
  closeKey: "",
  missing: [],
  buffer: 60,
  kept: 60,
  replayOn: true,
  clip: () => Promise.resolve(""),
  shot: noop,
  focus: false,
  toolsOff: null,
};

/**
 * The hidden hub rehearses an open (snip.rs `keep_warm`, while a game is in
 * front): the live hub's widgets render once, invisible, style and layout
 * included, and go in the same frame. Nothing is painted (the window is
 * hidden) and nothing is fetched (the widgets' reads start after 120 ms and
 * are dropped with them). What the first open needs (the code, the page)
 * is then in memory, not paged out while the game played.
 */
function HubRehearsal({ from, onDone }: { from: number; onDone: (ms: number) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const done = useRef(onDone);
  done.current = onDone;
  useLayoutEffect(() => {
    const el = box.current;
    el?.getBoundingClientRect();
    el?.querySelector('[data-kind="widget"]')?.getBoundingClientRect();
    done.current(performance.now() - from);
  }, [from]);
  return (
    <div ref={box} aria-hidden className="pointer-events-none fixed inset-0" style={{ visibility: "hidden" }}>
      <SnipHub live={REHEARSAL_LIVE} work={{ x: 0, y: 0, w: window.innerWidth, h: window.innerHeight }} keys={{}} onAction={noop} onBack={noop} onClose={noop} />
    </div>
  );
}
