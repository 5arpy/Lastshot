/**
 * A frame's control bar as its own small window ("detached"). The frame
 * stays clean for tracing over other apps; this bar plays and seeks a clip,
 * sets opacity, click-through and always-on-top, moves the frame, and puts
 * the controls back (Attach). The Pinned pictures in the main Lastshot window
 * can drive the same things (it sends the same commands).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { lastshot } from "../lib/bridge";
import { Btn, Icon } from "../viewer/ui";
import { Knob, Slider } from "../components/ValueControl";
import { TYPE_BLOCKED } from "./FrameWindow";
import { FI, fmtTime } from "./FrameWindow";
import { closeFrame, frames, saveBarDetached, type BarState, type Frame, type VState } from "./frames";

export default function FrameBar({ id }: { id: string }) {
  const [frame, setFrame] = useState<Frame | null>(null);
  const [vs, setVs] = useState<VState | null>(null);
  const [note, setNote] = useState("");
  // Collapsed to a tiny button / locked: one state for every frame's bar (the app keeps it, the global bars key flips it).
  const [bs, setBs] = useState<BarState>({ mini: false, locked: false });
  useEffect(() => {
    let alive = true;
    let off: (() => void) | undefined;
    void frames.barState().then((s) => alive && setBs(s), () => undefined);
    void frames.onBarState((s) => alive && setBs(s)).then((u) => (alive ? (off = u) : u()));
    return () => {
      alive = false;
      off?.();
    };
  }, []);
  const press = useRef<{ x: number; y: number; dragging: boolean } | null>(null);

  useEffect(() => {
    let alive = true;
    const offs: (() => void)[] = [];
    const take = (list: Frame[]) => alive && setFrame(list.find((f) => f.id === id) ?? null);
    void frames.list().then(take, () => undefined);
    void frames.onChange(take).then((u) => (alive ? offs.push(u) : u()));
    void frames.onState((s) => alive && s.id === id && setVs(s)).then((u) => (alive ? offs.push(u) : u()));
    return () => {
      alive = false;
      offs.forEach((u) => u());
    };
  }, [id]);

  const patch = useCallback((p: Parameters<typeof frames.update>[1]) => void frames.update(id, p).then(setFrame, () => undefined), [id]);
  const attach = useCallback(() => {
    saveBarDetached(false);
    void frames.control(id, { op: "attach" });
    void frames.bar(id, false);
  }, [id]);

  // Moving the frame itself (the bar has its own grip for moving the bar).
  const mv = useRef<{ cx: number; cy: number; x: number; y: number; w: number; h: number; pointer: number } | null>(null);
  const moveFrame = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    const pointer = e.pointerId;
    void frames.layout(id).then((l) => {
      if (!el.hasPointerCapture(pointer)) return;
      const me = l.me;
      const cur = l.cursor;
      if (!me || !cur) return;
      mv.current = { cx: cur[0], cy: cur[1], x: me[0], y: me[1], w: me[2], h: me[3], pointer };
    });
  };
  const moveMore = (e: React.PointerEvent) => {
    const m = mv.current;
    if (!m || e.pointerId !== m.pointer) return;
    if (e.buttons === 0) {
      mv.current = null;
      return;
    }
    void frames.cursor().then(([cx, cy]) => {
      if (mv.current === m) void frames.setRect(id, m.x + (cx - m.cx), m.y + (cy - m.cy), m.w, m.h).catch(() => undefined);
    });
  };
  const moveEnd = () => {
    mv.current = null;
  };

  if (!frame) return <div className="h-screen w-screen bg-[#14161c]" />;
  // The tiny button: a click opens the bar again, a drag moves it (like every floating bar).
  if (bs.mini) {
    return (
      <button
        type="button"
        className="grid h-screen w-screen cursor-grab select-none place-items-center overflow-hidden rounded-md bg-[#14161c] text-white/80 hover:bg-[#1d2029] hover:text-white"
        title="Show the frame's controls (click). Drag to move it.."
        aria-label="Show the frame's controls"
        data-testid="frame-bar-tiny"
        onPointerDown={(e) => {
          if (e.button === 0) press.current = { x: e.clientX, y: e.clientY, dragging: false };
        }}
        onPointerMove={(e) => {
          const p = press.current;
          if (!p || p.dragging || bs.locked || Math.hypot(e.clientX - p.x, e.clientY - p.y) < 4) return;
          p.dragging = true;
          void lastshot.startDragging();
        }}
        onPointerUp={() => {
          const p = press.current;
          press.current = null;
          if (p && !p.dragging) void frames.barSet(id, { mini: false });
        }}
      >
        <Icon d="M2 5h12M2 8h12M2 11h12" />
      </button>
    );
  }
  const video = frame.kind === "video";
  const btn = "grid h-6 w-6 shrink-0 place-items-center rounded text-white/80 hover:bg-white/12 hover:text-white";
  return (
    <div className="relative flex h-screen w-screen select-none items-center gap-0.5 overflow-hidden bg-[#14161c] pl-1 pr-1 text-white" data-testid="frame-bar">
      <div
        className="grid h-full w-5 shrink-0 cursor-grab place-items-center text-white/40 hover:text-white/80"
        title={bs.locked ? "This bar is locked: unlock it to move it" : "Drag to move this bar (it is remembered). Double-click puts it back under the frame."}
        onDoubleClick={() => void frames.barSet(id, { reset: true })}
        onPointerDown={(e) => {
          if (e.button === 0 && !bs.locked) void lastshot.startDragging();
        }}
        data-testid="frame-bar-grip"
      >
        <span className="h-3 w-1 rounded-sm bg-current" />
      </div>
      <div
        className="grid h-6 w-6 shrink-0 cursor-move place-items-center rounded text-white/70 hover:bg-white/12 hover:text-white"
        title="Drag to move the frame itself"
        onPointerDown={moveFrame}
        onPointerMove={moveMore}
        onPointerUp={moveEnd}
        onPointerCancel={moveEnd}
        onLostPointerCapture={moveEnd}
        data-testid="frame-bar-move"
      >
        <Icon d="M8 2v12M2 8h12M8 2 6 4M8 2l2 2M8 14l-2-2M8 14l2-2M2 8l2-2M2 8l2 2M14 8l-2-2M14 8l-2 2" />
      </div>
      {video && (
        <>
          <button type="button" className={btn} title={vs?.playing ? "Pause" : "Play"} onClick={() => void frames.control(id, { op: "playPause" })} data-testid="frame-bar-play">
            <Icon d={vs?.playing ? FI.pause : FI.play} />
          </button>
          <Slider
            onDark
            readout="none"
            min={0}
            max={Math.max(0.01, vs?.d ?? 0)}
            step={0.01}
            arrowStep={1}
            fineStep={0.1}
            unit=" s"
            format={(t) => fmtTime(t, true)}
            value={Math.min(vs?.t ?? 0, vs?.d ?? 0)}
            onChange={(t) => {
              setVs((s) => (s ? { ...s, t } : s));
              void frames.control(id, { op: "seek", t });
            }}
            typeBlocked={TYPE_BLOCKED}
            className="min-w-10 flex-1"
            aria-label="Position"
            title="Position. Drag; arrows 1 s (Shift 0.1 s, Ctrl 10 s)."
            testid="frame-bar-seek"
          />
          <span className="shrink-0 px-0.5 font-mono text-[10px] text-white/70">{fmtTime(vs?.t ?? 0, !vs?.playing)}</span>
          <button type="button" className={btn} title={vs?.muted ? "Sound on" : "Mute"} onClick={() => void frames.control(id, { op: "mute" })}>
            <Icon d={vs?.muted ? FI.mute : FI.sound} />
          </button>
          <Knob size={20} onDark readout="none" min={0} max={100} step={1} unit=" %" defaultValue={100} value={vs?.muted ? 0 : Math.round((vs?.vol ?? 1) * 100)} onChange={(v) => void frames.control(id, { op: "volume", v: v / 100 })} typeBlocked={TYPE_BLOCKED} aria-label="Volume" title="Volume. Drag up or down (Shift: fine), double-click: 100 %." />
        </>
      )}
      {!video && <span className="min-w-0 flex-1 truncate px-1 text-[11px] text-white/75">{frame.title}</span>}
      <div className="flex shrink-0 items-center gap-1 px-1" title="Opacity of the picture">
        <span className="text-white/60">
          <Icon d={FI.opacity} />
        </span>
        <Slider onDark readout="none" min={10} max={100} step={1} unit=" %" defaultValue={100} value={Math.round(frame.opacity * 100)} onChange={(v) => patch({ opacity: v / 100 })} typeBlocked={TYPE_BLOCKED} className="w-14" aria-label="Opacity" id="frame-opacity" />
      </div>
      <Btn title="Click-through: clicks reach the app below the frame" on={frame.clickThrough} onClick={() => patch({ clickThrough: !frame.clickThrough })}>
        <Icon d={FI.through} />
      </Btn>
      <Btn title="Always on top" on={frame.onTop} onClick={() => patch({ onTop: !frame.onTop })}>
        <Icon d={FI.pin} />
      </Btn>
      <Btn title={bs.locked ? "Unlock the bar (it can be moved again)" : "Lock the bar where it is"} className={bs.locked ? "bg-amber-400/20 !text-amber-300 ring-1 ring-amber-400/60" : undefined} onClick={() => void frames.barSet(id, { locked: !bs.locked })}>
        <Icon d={bs.locked ? "M4 7V5a4 4 0 0 1 8 0v2M3 7h10v7H3z" : "M4 7V5a4 4 0 0 1 7.5-1.9M3 7h10v7H3z"} />
      </Btn>
      <Btn title="Collapse the bar to a tiny button (the Collapse bars key does it too)" onClick={() => void frames.barSet(id, { mini: true })}>
        <Icon d="M3 8h10" />
      </Btn>
      <Btn title="Put the controls back on the frame" onClick={attach}>
        <Icon d="M14 9v5H9M14 14 8 8M9 3H3v10h4" />
      </Btn>
      <Btn
        title="Close the frame"
        onClick={() =>
          void closeFrame(id).then((ok) => {
            if (!ok) setNote("It holds things: close it from its own menu");
          })
        }
      >
        <Icon d={FI.close} />
      </Btn>
      {note && <span className="absolute inset-x-1 bottom-0 truncate bg-black/80 px-1 text-[10px] text-amber-300">{note}</span>}
    </div>
  );
}
