import { useEffect, useRef, useState } from "react";
import { CloseX } from "../components/Popup";
import { TOOLS } from "../annotate/StyleControls";
import { PALETTE } from "../annotate/shapes";
import { clockTime } from "../components/ControlBar";
import { DRAW_TOOL_KEYS } from "../editor/keys";
import { DRAW_KEYS, keyOfLabel } from "../editor/keyTables";
import { isTauri, lastshot } from "../lib/bridge";
import type { BarState } from "../lib/types";
import { cn } from "../utils/cn";
import { type Board, type DrawTool, FADE_CHOICES, MAIN_TOOLS, MORE_TOOLS, PEN_WIDTHS, clampFade } from "./drawPrefs";

/**
 * The Draw on screen toolbar. It only shows state and sends commands, so
 * it can sit inside the drawing window or in a small window of its own
 * (kept out of recordings, replays and screenshots while the drawing is in
 * them). A recording that runs meanwhile has its time, Stop and Pause here.
 */

/** What the toolbar shows. */
export interface DrawBarState {
  tool: DrawTool;
  mouse: boolean;
  color: string;
  width: number;
  canUndo: boolean;
  canRedo: boolean;
  /** Objects drawn. */
  count: number;
  hidden: boolean;
  /** "Bring back last" is on offer. */
  canRestore: boolean;
  board: Board;
  fade: number;
  /** Bumped to close an open menu (a click on the drawing, Esc, a tool key). */
  closeMenus: number;
}

/** What the toolbar asks for. */
export type DrawBarCmd =
  | { t: "tool"; id: DrawTool }
  | { t: "colour"; c: string }
  | { t: "width"; w: number }
  | { t: "undo" }
  | { t: "redo" }
  | { t: "clear" }
  | { t: "hidden"; on: boolean }
  | { t: "mouse"; on: boolean }
  | { t: "snip" }
  | { t: "restore" }
  | { t: "board"; b: Board }
  | { t: "zoom" }
  | { t: "fade"; s: number }
  | { t: "keys" }
  | { t: "close" }
  | { t: "menu"; open: boolean }
  /** A key pressed while the toolbar's own window had the focus. */
  | { t: "key"; key: string; code: string; ctrl: boolean; shift: boolean; alt: boolean };

export const DRAW_BAR_START: DrawBarState = {
  tool: "pen",
  mouse: false,
  color: PALETTE[0],
  width: 4,
  canUndo: false,
  canRedo: false,
  count: 0,
  hidden: false,
  canRestore: false,
  board: "none",
  fade: 0,
  closeMenus: 0,
};

export const svg = (d: string, cls = "h-4 w-4") => (
  <svg viewBox="0 0 16 16" className={cn(cls, "fill-none stroke-current")} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    <path d={d} />
  </svg>
);
export const ICON = {
  grip: "M6 3.5h.01M10 3.5h.01M6 8h.01M10 8h.01M6 12.5h.01M10 12.5h.01",
  undo: "M5.5 4L2.5 7l3 3M2.5 7h7a4 4 0 0 1 0 8H8",
  redo: "M10.5 4l3 3-3 3M13.5 7h-7a4 4 0 0 0 0 8H8",
  clear: "M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.7 9h5.6l.7-9",
  eye: "M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8 12.1 12.5 8 12.5 1.5 8 1.5 8zM8 10a2 2 0 1 0 0-4 2 2 0 0 0 0 4z",
  eyeOff: "M2 2l12 12M6.6 6.6a2 2 0 0 0 2.8 2.8M4.2 4.6C2.6 5.8 1.5 8 1.5 8s2.4 4.5 6.5 4.5c1.3 0 2.4-.4 3.3-1M7 3.6c.3 0 .7-.1 1-.1 4.1 0 6.5 4.5 6.5 4.5s-.5 1-1.5 2.1",
  mouse: "M4 2l8.5 6-3.6.8 2.3 4.4-1.7.9-2.3-4.4L4.5 12z",
  camera: "M2 5h3l1.5-2h3L11 5h3v8H2zM8 11.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z",
  more: "M3.5 8h.01M8 8h.01M12.5 8h.01",
  shapes: "M2.5 13.5l4-7 4 7zM10 2.5h3.5V6H10z",
  eraser: "M6.5 13.5h7M3.2 9.8l5.6-6.3 4.3 3.8-5.6 6.2H5.8z",
  close: "M4 4l8 8M12 4l-8 8",
};

interface Props {
  s: DrawBarState;
  act: (cmd: DrawBarCmd) => void;
  /** The handle the bar is moved by. */
  grip: React.ReactNode;
  /** Menus open upwards (the bar is low on the screen). */
  low?: boolean;
}

export default function DrawToolbar({ s, act, grip, low = false }: Props) {
  const [menu, setMenuState] = useState<null | "more" | "width" | "colour" | "tools">(null);
  const actRef = useRef(act);
  actRef.current = act;
  const setMenu = (next: typeof menu | ((m: typeof menu) => typeof menu)) =>
    setMenuState((m) => {
      const v = typeof next === "function" ? next(m) : next;
      if (!!v !== !!m) queueMicrotask(() => actRef.current({ t: "menu", open: !!v }));
      return v;
    });
  // The drawing asks for open menus to close (a click on it, Esc, a tool key).
  useEffect(() => {
    setMenu(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.closeMenus]);

  // A recording that runs while drawing: its time, Stop and Pause.
  const [rec, setRec] = useState<BarState | null>(null);
  const recBase = useRef({ seconds: 0, at: Date.now() });
  const [, recTick] = useState(0);
  useEffect(() => {
    if (!isTauri()) return;
    const apply = (b: BarState) => {
      setRec(b);
      recBase.current = { seconds: b.recording?.seconds ?? 0, at: Date.now() };
    };
    void lastshot.getBarState().then(apply).catch(() => undefined);
    const off = lastshot.onRecording(apply);
    const t = setInterval(() => recTick((n) => n + 1), 500);
    return () => {
      void off.then((f) => f());
      clearInterval(t);
    };
  }, []);
  const recording = rec?.recording ?? null;
  const recSeconds = recording ? recBase.current.seconds + (recording.paused ? 0 : (Date.now() - recBase.current.at) / 1000) : 0;

  const keyOf = (label: string) => keyOfLabel("draw", DRAW_KEYS, label);
  const tip = (text: string, label: string) => {
    const k = keyOf(label);
    return k ? `${text} (${k})` : text;
  };
  const btn = "inline-flex h-8 min-w-8 items-center justify-center rounded-lg px-1.5 text-white/80 hover:bg-white/10 disabled:opacity-35";
  // Menus open towards the middle of the screen (up when the bar is low).
  const pop = low ? "bottom-full mb-1" : "top-full mt-1";
  const toolLabel = (id: DrawTool) => (id === "eraser" ? "Eraser: drag over drawings" : (TOOLS.find((x) => x.id === id)?.label ?? id));
  const toolIcon = (id: DrawTool) => (id === "eraser" ? ICON.eraser : (TOOLS.find((x) => x.id === id)?.icon ?? ICON.shapes));
  const toolButton = (id: DrawTool) => {
    const label = toolLabel(id);
    const on = s.tool === id && !s.mouse;
    return (
      <button
        key={id}
        type="button"
        title={tip(label, DRAW_TOOL_KEYS.find((x) => x.tool === id)?.label ?? "") || label}
        aria-label={label}
        aria-pressed={on}
        data-testid={`draw-tool-${id}`}
        onClick={() => act({ t: "tool", id })}
        className={cn(btn, on && "bg-[#5d72db] text-white hover:bg-[#5d72db]")}
      >
        {svg(toolIcon(id))}
      </button>
    );
  };
  const sep = <div className="mx-0.5 h-6 w-px shrink-0 bg-white/15" />;

  return (
    <>
        {grip}
        {recording && (
          <>
            <button
              type="button"
              className="flex h-8 items-center gap-1.5 rounded-lg bg-red-500/90 px-2 font-medium text-white hover:bg-red-500"
              title={`Stop the recording and save it${rec?.hotkeyRecord ? ` (${rec.hotkeyRecord})` : ""}. Esc only stops drawing; the recording goes on.`}
              onClick={() => void lastshot.stopRecording().catch(() => undefined)}
              data-testid="draw-stop-rec"
            >
              <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-current">
                <rect x="3" y="3" width="10" height="10" rx="1.5" />
              </svg>
              <span className="font-mono tabular-nums">{clockTime(recSeconds)}</span>
            </button>
            <button
              type="button"
              className={btn}
              title={`${recording.paused ? "Resume" : "Pause"} the recording${rec?.hotkeyPause ? ` (${rec.hotkeyPause})` : ""}`}
              onClick={() => void lastshot.pauseRecording(!recording.paused).catch(() => undefined)}
              data-testid="draw-pause-rec"
            >
              <svg viewBox="0 0 16 16" className="h-4 w-4 fill-current">
                <path d={recording.paused ? "M5 3.5v9l7-4.5z" : "M4.5 3h2.5v10H4.5zM9 3h2.5v10H9z"} />
              </svg>
            </button>
            {sep}
          </>
        )}
        {MAIN_TOOLS.map((id) => toolButton(id))}
        <div className="relative">
          <button
            type="button"
            title={`More tools: ${MORE_TOOLS.map((id) => toolLabel(id)).join(", ")}`}
            aria-pressed={MORE_TOOLS.includes(s.tool) && !s.mouse}
            data-testid="draw-tools-more"
            onClick={() => setMenu((m) => (m === "tools" ? null : "tools"))}
            className={cn(btn, "gap-0.5", MORE_TOOLS.includes(s.tool) && !s.mouse && "bg-[#5d72db] text-white hover:bg-[#5d72db]", menu === "tools" && "bg-white/15")}
          >
            {svg(MORE_TOOLS.includes(s.tool) ? toolIcon(s.tool) : ICON.shapes)}
            <span className="text-[9px] text-white/60">▾</span>
          </button>
          {menu === "tools" && (
            <div className={cn("absolute left-0 z-30 flex items-center gap-0.5 rounded-lg border border-white/10 bg-[#1c1e25] p-1 shadow-2xl", pop)} data-testid="draw-tools-menu">
              {MORE_TOOLS.map((id) => toolButton(id))}
            </div>
          )}
        </div>
        {sep}
        <div className="relative">
          <button
            type="button"
            title={`Colour ${s.color}: the palette or any colour (${keyOf("Colour 1 (red)") || "1"}–${keyOf(`Colour ${PALETTE.length} (black)`) || PALETTE.length})`}
            data-testid="draw-colour"
            onClick={() => setMenu((m) => (m === "colour" ? null : "colour"))}
            className={cn(btn, "gap-0.5", menu === "colour" && "bg-white/15")}
          >
            <span className="h-5 w-5 rounded-full border-2 border-white/70" style={{ background: s.color }} />
            <span className="text-[9px] text-white/60">▾</span>
          </button>
          {menu === "colour" && (
            <div className={cn("absolute left-0 z-30 flex items-center gap-1 rounded-lg border border-white/10 bg-[#1c1e25] p-1.5 shadow-2xl", pop)} data-testid="draw-colours">
              {PALETTE.map((c, i) => (
                <button
                  key={c}
                  type="button"
                  title={tip(`Colour ${c}`, `Colour ${i + 1} (${["red", "yellow", "green", "blue", "purple", "white", "black"][i]})`)}
                  onClick={() => {
                    act({ t: "colour", c });
                    setMenu(null);
                  }}
                  className={cn("mx-px h-6 w-6 shrink-0 rounded-full border-2", s.color.toLowerCase() === c ? "border-white" : "border-white/20")}
                  style={{ background: c }}
                />
              ))}
              <label className="relative mx-px h-6 w-6 shrink-0 cursor-pointer overflow-hidden rounded-full border-2 border-dashed border-white/30" title="Any colour">
                <input
                  type="color"
                  aria-label="Custom colour"
                  value={/^#[0-9a-f]{6}$/i.test(s.color) ? s.color : "#ffffff"}
                  onChange={(e) => act({ t: "colour", c: e.target.value })}
                  className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
                />
                <span className="pointer-events-none grid h-full place-items-center text-[10px] text-white/60">+</span>
              </label>
            </div>
          )}
        </div>
        <div className="relative">
          <button
            type="button"
            title={`Pen width ${s.width} px (${keyOf("Thinner") || "["} / ${keyOf("Thicker") || "]"}, Ctrl+wheel)`}
            data-testid="draw-width"
            onClick={() => setMenu((m) => (m === "width" ? null : "width"))}
            className={cn(btn, "gap-1")}
          >
            <span className="rounded-full bg-white" style={{ width: Math.min(14, 2 + s.width / 2), height: Math.min(14, 2 + s.width / 2) }} />
            <span className="tabular-nums text-[11px] text-white/60">{s.width}</span>
          </button>
          {menu === "width" && (
            <div className={cn("absolute left-0 z-30 flex items-center gap-1 rounded-lg border border-white/10 bg-[#1c1e25] p-1.5 shadow-2xl", pop)} data-testid="draw-widths">
              {PEN_WIDTHS.map((w) => (
                <button
                  key={w}
                  type="button"
                  title={`${w} px`}
                  onClick={() => act({ t: "width", w })}
                  className={cn("grid h-8 w-8 place-items-center rounded-md hover:bg-white/10", s.width === w && "bg-white/15")}
                >
                  <span className="rounded-full bg-white" style={{ width: Math.min(18, 2 + w / 1.5), height: Math.min(18, 2 + w / 1.5) }} />
                </button>
              ))}
              <input
                type="number"
                min={1}
                max={200}
                title="Any width (px)"
                defaultValue={s.width}
                key={s.width}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.key === "Enter") act({ t: "width", w: Number((e.target as HTMLInputElement).value) || s.width });
                }}
                onBlur={(e) => Number(e.target.value) !== s.width && act({ t: "width", w: Number(e.target.value) || s.width })}
                className="h-7 w-14 rounded-md border border-white/15 bg-black/30 px-1.5 text-[12px] text-white outline-none"
              />
            </div>
          )}
        </div>
        {sep}
        <button
          type="button"
          className={btn}
          title={`${tip("Undo", "Undo")}${keyOf("Redo") ? ` · redo: ${keyOf("Redo")}` : ""}`}
          disabled={!s.canUndo}
          onClick={() => act({ t: "undo" })}
          data-testid="draw-undo"
        >
          {svg(ICON.undo)}
        </button>
        <button type="button" className={btn} title={tip("Clear the drawing", "Clear the drawing")} disabled={!s.count} onClick={() => act({ t: "clear" })} data-testid="draw-clear">
          {svg(ICON.clear)}
        </button>
        {s.hidden && (
          // Shown only while the drawing is hidden (I), so it can always come back with a click.
          <button type="button" className={cn(btn, "bg-white/15 text-white")} title={tip("Show the drawing", "Hide / show the drawing")} onClick={() => act({ t: "hidden", on: false })} data-testid="draw-ink">
            {svg(ICON.eyeOff)}
          </button>
        )}
        {sep}
        <button
          type="button"
          className={cn(btn, "gap-1.5 px-2", s.mouse && "bg-[#2f9e6b] text-white hover:bg-[#2f9e6b]")}
          title={
            s.mouse
              ? "Mouse mode is on: clicks go to the apps under the drawing. Pick a tool (or click here) to draw again."
              : `${tip("Use the mouse: the drawing stays, clicks go to the apps under it", "Use the mouse (click-through)")}. ${keyOf("Keep the drawing, the mouse is back") || "Enter"}: the same. ${keyOf("Cancel what you just drew (the mouse is back)") || "Esc"}: throw away what you just drew, the mouse is back`
          }
          aria-pressed={s.mouse}
          onClick={() => act({ t: "mouse", on: !s.mouse })}
          data-testid="draw-mouse"
        >
          {svg(ICON.mouse)}
          <span className="whitespace-nowrap">{s.mouse ? "Mouse on" : "Mouse"}</span>
        </button>
        <button type="button" className={btn} title={tip("Take a screenshot with the drawing", "Take a screenshot with the drawing")} onClick={() => act({ t: "snip" })} data-testid="draw-snip">
          {svg(ICON.camera)}
        </button>
        {s.canRestore && (
          <button
            type="button"
            className="whitespace-nowrap rounded-lg px-2 py-1.5 text-[12px] text-[#9fb0ff] hover:bg-white/10"
            title="Bring back the drawing you had when you last stopped"
            onClick={() => act({ t: "restore" })}
            data-testid="draw-restore"
          >
            Bring back last
          </button>
        )}
        <div className="relative">
          <button
            type="button"
            className={cn(btn, menu === "more" && "bg-white/15")}
            title="More: redo, hide the drawing, whiteboard, fading ink"
            onClick={() => setMenu((m) => (m === "more" ? null : "more"))}
            data-testid="draw-more"
          >
            {svg(ICON.more, "h-4 w-4 stroke-[2.5]")}
          </button>
          {menu === "more" && (
            <div className={cn("absolute right-0 z-30 w-64 space-y-2.5 rounded-lg border border-white/10 bg-[#1c1e25] p-2.5 text-[12px] text-white/80 shadow-2xl", pop)} data-testid="draw-menu">
              <div className="-mb-1 flex justify-end">
                <CloseX onClick={() => setMenu(null)} className="h-5 w-5 text-white/70" />
              </div>
              <div className="grid grid-cols-2 gap-1">
                <button
                  type="button"
                  disabled={!s.canRedo}
                  onClick={() => act({ t: "redo" })}
                  data-testid="draw-redo"
                  className="flex items-center gap-1.5 rounded-md border border-white/10 px-2 py-1 text-left hover:bg-white/10 disabled:opacity-35"
                >
                  {svg(ICON.redo, "h-3.5 w-3.5")} Redo{keyOf("Redo") && <span className="ml-auto text-white/40">{keyOf("Redo")}</span>}
                </button>
                <button
                  type="button"
                  aria-pressed={s.hidden}
                  onClick={() => act({ t: "hidden", on: !s.hidden })}
                  data-testid="draw-ink-menu"
                  className={cn("flex items-center gap-1.5 rounded-md border px-2 py-1 text-left", s.hidden ? "border-[#5d72db] bg-[#5d72db]/20 text-white" : "border-white/10 hover:bg-white/10")}
                >
                  {svg(s.hidden ? ICON.eyeOff : ICON.eye, "h-3.5 w-3.5")} Hide{keyOf("Hide / show the drawing") && <span className="ml-auto text-white/40">{keyOf("Hide / show the drawing")}</span>}
                </button>
              </div>
              <div>
                <div className="mb-1 text-white/50">Behind the drawing</div>
                <div className="grid grid-cols-2 gap-1">
                  {(
                    [
                      ["none", "The screen", ""],
                      ["dim", "Dimmed screen", ""],
                      ["white", "Whiteboard", "Whiteboard"],
                      ["black", "Blackboard", "Blackboard"],
                    ] as [Board, string, string][]
                  ).map(([b, label, keyLabel]) => (
                    <button
                      key={b}
                      type="button"
                      onClick={() => act({ t: "board", b })}
                      className={cn("rounded-md border px-2 py-1 text-left", s.board === b ? "border-[#5d72db] bg-[#5d72db]/20 text-white" : "border-white/10 hover:bg-white/10")}
                    >
                      {label}
                      {keyLabel && keyOf(keyLabel) && <span className="ml-1 text-white/40">{keyOf(keyLabel)}</span>}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={() => act({ t: "zoom" })}
                  title="Magnify the screen like ZoomIt: the pointer moves the view, the wheel zooms, a click holds it still so you can draw on it. Z or Esc leaves."
                  className="mt-1 w-full rounded-md border border-white/10 px-2 py-1 text-left hover:bg-white/10"
                  data-testid="draw-zoom-menu"
                >
                  Zoom the screen{keyOf("Zoom the screen (wheel zooms, a click holds it, Esc leaves)") && <span className="ml-1 text-white/40">{keyOf("Zoom the screen (wheel zooms, a click holds it, Esc leaves)")}</span>}
                </button>
              </div>
              <div>
                <div className="mb-1 text-white/50">Ink fades away after</div>
                <div className="flex flex-wrap items-center gap-1">
                  {FADE_CHOICES.map((sec) => (
                    <button
                      key={sec}
                      type="button"
                      onClick={() => act({ t: "fade", s: sec })}
                      className={cn("rounded-md border px-2 py-1", s.fade === sec ? "border-[#5d72db] bg-[#5d72db]/20 text-white" : "border-white/10 hover:bg-white/10")}
                    >
                      {sec ? `${sec} s` : "Never"}
                    </button>
                  ))}
                  <input
                    type="number"
                    min={0}
                    max={600}
                    step={0.5}
                    title="Any number of seconds (0 = never)"
                    defaultValue={FADE_CHOICES.includes(s.fade) ? "" : s.fade}
                    placeholder="s"
                    onKeyDown={(e) => {
                      e.stopPropagation();
                      if (e.key === "Enter") act({ t: "fade", s: clampFade((e.target as HTMLInputElement).value) });
                    }}
                    onBlur={(e) => e.target.value !== "" && act({ t: "fade", s: clampFade(e.target.value) })}
                    className="h-7 w-14 rounded-md border border-white/15 bg-black/30 px-1.5 text-white outline-none"
                  />
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  setMenu(null);
                  act({ t: "keys" });
                }}
                data-testid="draw-keys"
                className="flex w-full items-center gap-1.5 rounded-md border border-white/10 px-2 py-1 text-left hover:bg-white/10"
              >
                All keys (change them in Settings › Shortcuts)<span className="ml-auto text-white/40">F1</span>
              </button>
            </div>
          )}
        </div>
        <button type="button" className={btn} title="Stop drawing (the drawing goes; Bring back restores it)" onClick={() => act({ t: "close" })} data-testid="draw-close">
          {svg(ICON.close)}
        </button>
    </>
  );
}
