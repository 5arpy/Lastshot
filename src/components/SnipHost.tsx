import { useEffect, useState } from "react";
import SnipOverlay from "./SnipOverlay";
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
  useEffect(() => {
    if (!isTauri()) return;
    // Nothing of the page may show before the frozen picture does.
    document.documentElement.style.background = "transparent";
    document.body.style.background = "transparent";
    let alive = true;
    const offs = [
      lastshot.onSnipOpen((o) => alive && setOpen(o)),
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
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      for (const off of offs) void off.then((f) => f());
    };
  }, []);

  if (open == null) return null;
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
  return <SnipOverlay key={open.seq} seq={open.seq} />;
}
