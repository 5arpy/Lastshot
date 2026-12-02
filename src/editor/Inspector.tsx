import { useRef, useState } from "react";
import StyleControls, { type ArrangeActions } from "../annotate/StyleControls";
import { editorKey, editorTip } from "./keyTables";
import type { Shape, Style, Tool } from "../annotate/shapes";
import { formatBytes } from "../lib/format";
import { shownPath } from "../lib/pathDisplay";
import type { ClipMetadata } from "../lib/types";
import { timecode, parseTime } from "../timeline/view";
import { cn } from "../utils/cn";
import { DEFAULT_FX, type AudioFx, type Background, type EdItem, type EdProject, type Picture, outputFps, outputSize } from "./project";
import { rateOf } from "../timeline/model";
import { MAX_SPEED, MIN_SPEED, SPEED_PRESETS, hasSpeed, speedLabel } from "./speed";
import NumberField from "../components/NumberField";
import { baseBox, boxOf, placement, type PicBox } from "./compose";
import { ANCHORS, MAX_FACTOR, type Anchor, picFromBox, resizeTo } from "./transform";
import { Ico, I, Section, Seg, Slide } from "./ui";

/**
 * The right-hand panel: what the selection is and its settings. Good
 * defaults show first; custom values are typed next to every slider.
 */

export interface EditorDefaults {
  stillSec: number;
  shapeSec: number;
  rowSize: string;
  setStillSec: (n: number) => void;
  setShapeSec: (n: number) => void;
  setRowSize: (s: string) => void;
}

export interface InspectorProps {
  defaults?: EditorDefaults;
  p: EdProject;
  sel: EdItem[];
  /** commit false = still dragging (one undo step per drag). */
  patchItems: (fn: (it: EdItem) => Partial<EdItem>, commit: boolean, label: string) => void;
  patchProject: (patch: Partial<EdProject>, label: string) => void;
  /** Places an item at a time / gives it a length (keeps the track tidy). */
  onMoveTo: (id: string, t: number) => void;
  onLength: (id: string, d: number) => void;
  // Annotations
  style: Style;
  onStyle: (p: Partial<Style>) => void;
  tool: Tool;
  arrange: ArrangeActions;
  onCrop: (it: EdItem) => void;
  onDetachAudio: () => void;
  /** Speed of the selected clips (0 = a held frame); what follows moves along. */
  onSpeed: (rate: number) => void;
  /** Holds the frame at the playhead. */
  onFreeze: () => void;
  /** The edit becomes 9:16 with the blurred background. */
  onMakeVertical: () => void;
  /** Make vertical short: 1080x1920 with a 9:16 window to drag over the picture. */
  onVerticalShort: () => void;
  onAudioExport: () => void;
  /** A missing file: pick it again / drop its items from the edit. */
  onRelink: (it: EdItem) => void;
  onRemoveMissing: (it: EdItem) => void;
  // The clip the project was opened from
  clip: ClipMetadata | null;
  flushMs?: number;
  clipActions: ClipActions | null;
  fps: number;
}

export interface ClipActions {
  rename: (name: string) => void;
  favorite: () => void;
  tags: (tags: string[]) => void;
  reveal: () => void;
  openExternal: () => void;
  copyFile: () => void;
  moveToLibrary?: () => void;
  splitFile: () => void;
  discard: () => void;
  /** What Discard removes, said in the confirm. */
  discardNote: string;
}

const SIZES: { v: string; label: string; w: number; h: number; title?: string }[] = [
  { v: "1920x1080", label: "1080p", w: 1920, h: 1080 },
  { v: "1280x720", label: "720p", w: 1280, h: 720 },
  { v: "2560x1440", label: "1440p", w: 2560, h: 1440 },
  { v: "3840x2160", label: "4K", w: 3840, h: 2160 },
  { v: "1080x1920", label: "Vertical 9:16", w: 1080, h: 1920, title: "Shorts, TikTok, Reels (1080×1920)" },
  { v: "1080x1350", label: "4:5", w: 1080, h: 1350, title: "Instagram feed (1080×1350)" },
  { v: "1080x1080", label: "Square", w: 1080, h: 1080 },
];

/** Speed of the selected clips: presets, a typed value, the pitch, and what it does to the length. */
function SpeedSection({ items, onSpeed, onFreeze, patch }: { items: EdItem[]; onSpeed: (r: number) => void; onFreeze: () => void; patch: InspectorProps["patchItems"] }) {
  const r = rateOf(items[0]);
  const same = items.every((i) => rateOf(i) === r);
  const sound = items.some((i) => i.kind === "audio" || (i.kind === "video" && i.hasAudio));
  const pitch = items.some((i) => i.audio?.pitch);
  // The part of the file it plays, and how long that is at 1x.
  const span = items[0].duration * (r || 1);
  return (
    <Section id="speed" title="Speed" extra={<span className="font-mono text-[10px] text-ink-4">{same ? speedLabel(r) : "mixed"}</span>}>
      <Seg
        value={same ? r : -1}
        onChange={(v) => onSpeed(v)}
        options={[...SPEED_PRESETS.map((v) => ({ v, label: `${v}x`, title: v === 1 ? "Normal speed" : v < 1 ? "Slow motion" : "Faster" })), { v: 0, label: "Freeze", title: "Holds the first frame for the same length" }]}
      />
      <label className="flex items-center gap-2 text-[11px] text-ink-3" title={editorTip("Clip speed", "Type a speed from 0.1x to 10x; 1 is normal")}>
        Speed
        <NumberField
          mixed={!same}
          value={same && r > 0 ? r : 1}
          min={MIN_SPEED}
          max={MAX_SPEED}
          step={0.05}
          digits={2}
          onChange={(v) => onSpeed(v)}
          aria-label="Clip speed (1 = normal)"
          testid="speed-input"
          className="w-16 rounded border border-line bg-surface-2 px-1.5 py-0.5 text-right font-mono text-[11px] text-ink focus:border-accent focus:outline-none"
        />
        x
        {items.length === 1 && r > 0 && <span className="ml-auto font-mono text-[10.5px] text-ink-4" title="How long this part of the file takes at normal speed">{span.toFixed(2)} s at normal speed</span>}
      </label>
      {sound && r !== 1 && r > 0 && (
        <Toggle on={!pitch} onClick={() => patch((it) => (it.kind === "audio" || it.kind === "video" ? { audio: { ...DEFAULT_FX, ...it.audio, pitch: pitch ? undefined : true } } : {}), true, pitch ? "Keep the pitch" : "Pitch follows the speed")} title="On: voices sound normal at any speed. Off: the pitch rises and falls with the speed, like a tape.">
          Keep the pitch
        </Toggle>
      )}
      <p className="text-[10.5px] leading-snug text-ink-4">
        The clip plays the same part of the file, faster or slower: what follows moves along, and texts and markers keep to their moment. {r === 0 ? "A held frame has no sound." : r > 4 ? "Past 4x the preview plays it muted." : ""}
      </p>
      <button type="button" onClick={onFreeze} className="self-start text-[11px] text-ink-3 underline-offset-2 hover:text-ink hover:underline" title={editorTip("Freeze frame at the playhead", "Hold the frame at the playhead for 2 s")}>
        Freeze the frame at the playhead
      </button>
    </Section>
  );
}

/** Fades and the dissolve of a picture (they show over what is under it, or over black). */
function PictureFades({ items, patch }: { items: EdItem[]; patch: InspectorProps["patchItems"] }) {
  const q = items[0].pic ?? {};
  const set = (x: Partial<Picture>, commit: boolean, label: string) => patch((it) => (it.kind === "video" || it.kind === "image" ? { pic: { ...it.pic, ...x } } : {}), commit, label);
  const max = Math.max(0.1, Math.min(10, items[0].duration / 2));
  return (
    <>
      <Slide label="Fade in" value={q.fadeIn ?? 0} min={0} max={max} step={0.05} unit="s" reset={0} onChange={(v) => set({ fadeIn: v || undefined }, false, "Picture fade in")} onCommit={(v) => set({ fadeIn: v || undefined }, true, "Picture fade in")} />
      <Slide label="Fade out" value={q.fadeOut ?? 0} min={0} max={max} step={0.05} unit="s" reset={0} onChange={(v) => set({ fadeOut: v || undefined }, false, "Picture fade out")} onCommit={(v) => set({ fadeOut: v || undefined }, true, "Picture fade out")} />
      <div className="flex flex-wrap items-center gap-1">
        <Toggle on={!!q.xfade} onClick={() => set({ xfade: q.xfade ? undefined : 0.5 }, true, q.xfade ? "No dissolve" : "Dissolve")} title="Starts showing half a second early, fading in over the clip before it (a cross dissolve). Move the clip so it overlaps the end of the one before it on another track, or keep it back to back.">
          Dissolve from the previous
        </Toggle>
        <Toggle
          on={!!q.fadeIn && !!q.fadeOut}
          onClick={() => (q.fadeIn && q.fadeOut ? set({ fadeIn: undefined, fadeOut: undefined }, true, "No fades") : set({ fadeIn: 0.5, fadeOut: 0.5 }, true, "Dip to black"))}
          title={q.fadeIn && q.fadeOut ? "Fades in and out are on; click to take both off" : "Fades in and out over black, half a second each"}
        >
          Dip to black
        </Toggle>
      </div>
      {!!q.xfade && <Slide label="Dissolve" value={q.xfade} min={0.1} max={3} step={0.05} unit="s" reset={0.5} onChange={(v) => set({ xfade: v }, false, "Dissolve")} onCommit={(v) => set({ xfade: v }, true, "Dissolve")} />}
    </>
  );
}

function TimeField({ label, value, fps, onCommit }: { label: string; value: number; fps: number; onCommit: (v: number) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  const [bad, setBad] = useState(false);
  const cancel = useRef(false);
  return (
    <label className="flex items-center justify-between gap-2 text-[11px] text-ink-3" title={bad ? "That was not a time, so it was left as it was. Try 1:05.10, 65.2 or +2" : "Type a time (1:05.10, 65.2) or +2 / -0.5 to move by that much"}>
      {label}
      <input
        value={draft ?? timecode(value, fps)}
        placeholder="1:05.10"
        onChange={(e) => (setDraft(e.target.value), setBad(false))}
        onFocus={(e) => e.target.select()}
        onBlur={() => {
          // Esc cancels: the typed text must not be applied.
          if (draft !== null && !cancel.current) {
            const t = parseTime(draft, value);
            if (t !== null && t >= 0) onCommit(t);
            else if (draft.trim() && draft !== timecode(value, fps)) setBad(true);
          }
          cancel.current = false;
          setDraft(null);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
          if (e.key === "Escape") {
            cancel.current = true;
            setDraft(null);
            (e.target as HTMLInputElement).blur();
          }
        }}
        className={cn("w-24 rounded border bg-surface-2 px-1.5 py-0.5 text-right font-mono text-[11px] text-ink focus:border-accent focus:outline-none", bad ? "border-danger" : "border-line")}
      />
    </label>
  );
}

function Toggle({ on, onClick, children, title }: { on: boolean; onClick: () => void; children: React.ReactNode; title?: string }) {
  return (
    <button
      type="button"
      title={title}
      onClick={onClick}
      className={cn("rounded-md border px-2 py-1 text-[11px]", on ? "border-accent bg-accent/15 text-accent-fg" : "border-line bg-surface-2 text-ink-2 hover:text-ink")}
    >
      {children}
    </button>
  );
}

function AudioSection({ items, patch, onDetach, onExport }: { items: EdItem[]; patch: InspectorProps["patchItems"]; onDetach?: () => void; onExport: () => void }) {
  const fx: AudioFx = { ...DEFAULT_FX, ...items[0].audio };
  const set = (p: Partial<AudioFx>, commit: boolean, label: string) => patch((it) => (it.kind === "audio" || it.hasAudio ? { audio: { ...DEFAULT_FX, ...it.audio, ...p } } : {}), commit, label);
  const eq = fx.eq ?? [0, 0, 0];
  const db = (v: number) => (v > 0 ? 20 * Math.log10(v) : -Infinity);
  // A fade is no longer than half the clip (the picture's fades follow the same rule): a 2 s clip cannot get a 10 s fade.
  const fadeMax = Math.max(0.1, Math.min(10, items[0].duration / 2));
  return (
    <Section id="audio" title="Audio" extra={<span className="font-mono text-[10px] text-ink-4">{fx.muted ? "muted" : `${Math.round(fx.volume * 100)} %`}</span>}>
      <div className="flex flex-wrap gap-1">
        <Toggle on={!!fx.muted} onClick={() => set({ muted: !fx.muted }, true, "Mute")}>
          {fx.muted ? "Muted" : "Mute"}
        </Toggle>
        <Toggle on={!!fx.normalize} onClick={() => set({ normalize: !fx.normalize }, true, "Normalise")} title="Make it as loud as it can go without clipping (-1 dB peak)">
          Normalise
        </Toggle>
        {onDetach && (
          <Toggle on={false} onClick={onDetach} title={editorTip("Detach audio", "Puts the clip's sound on an audio track of its own")}>
            Detach audio
          </Toggle>
        )}
      </div>
      <Slide
        label={`Volume (${Number.isFinite(db(fx.volume)) ? `${db(fx.volume) >= 0 ? "+" : ""}${db(fx.volume).toFixed(1)} dB` : "off"})`}
        value={fx.volume * 100}
        min={0}
        max={400}
        step={1}
        unit="%"
        reset={100}
        loudness="percent"
        onChange={(v) => set({ volume: v / 100 }, false, "Volume")}
        onCommit={(v) => set({ volume: v / 100 }, true, "Volume")}
      />
      <div className="grid grid-cols-2 gap-2">
        <Slide label="Fade in" value={fx.fadeIn} min={0} max={fadeMax} step={0.1} unit="s" reset={0} onChange={(v) => set({ fadeIn: v }, false, "Fade in")} onCommit={(v) => set({ fadeIn: v }, true, "Fade in")} />
        <Slide label="Fade out" value={fx.fadeOut} min={0} max={fadeMax} step={0.1} unit="s" reset={0} onChange={(v) => set({ fadeOut: v }, false, "Fade out")} onCommit={(v) => set({ fadeOut: v }, true, "Fade out")} />
      </div>
      <Slide
        label={fx.pan === 0 ? "Pan (centre)" : fx.pan < 0 ? "Pan (left)" : "Pan (right)"}
        value={fx.pan * 100}
        min={-100}
        max={100}
        step={1}
        reset={0}
        onChange={(v) => set({ pan: v / 100 }, false, "Pan")}
        onCommit={(v) => set({ pan: v / 100 }, true, "Pan")}
      />
      <Section id="eq" title="Equaliser" defaultOpen={false} extra={eq.some((x) => x) ? <button type="button" className="text-[10.5px] text-ink-4 hover:text-ink" onClick={() => set({ eq: [0, 0, 0] }, true, "EQ")}>Reset</button> : null}>
        <div className="flex flex-wrap gap-1">
          {(
            [
              ["Flat", [0, 0, 0]],
              ["Voice", [-4, 3, 2]],
              ["Less bass", [-8, 0, 0]],
              ["Bass boost", [6, 0, -1]],
              ["Bright", [0, 0, 5]],
            ] as [string, [number, number, number]][]
          ).map(([n, v]) => (
            <Toggle key={n} on={eq.join() === v.join()} onClick={() => set({ eq: v }, true, "EQ")}>
              {n}
            </Toggle>
          ))}
        </div>
        {(["Low (bass)", "Mid (voice)", "High (treble)"] as const).map((n, k) => (
          <Slide
            key={n}
            label={n}
            value={eq[k]}
            min={-12}
            max={12}
            step={0.5}
            unit="dB"
            reset={0}
            onChange={(v) => set({ eq: eq.map((x, j) => (j === k ? v : x)) as [number, number, number] }, false, "EQ")}
            onCommit={(v) => set({ eq: eq.map((x, j) => (j === k ? v : x)) as [number, number, number] }, true, "EQ")}
          />
        ))}
      </Section>
      <Section id="gate" title="Noise gate" defaultOpen={false}>
        <p className="text-[10.5px] leading-snug text-ink-4">Silences the quiet parts (fan hum, keyboard) between words. Applied on export.</p>
        <div className="flex gap-1">
          <Toggle on={fx.gate == null} onClick={() => set({ gate: null }, true, "Noise gate")}>
            Off
          </Toggle>
          <Toggle on={fx.gate != null} onClick={() => set({ gate: fx.gate ?? -45 }, true, "Noise gate")}>
            On
          </Toggle>
        </div>
        {fx.gate != null && (
          <Slide label="Threshold" value={fx.gate} min={-80} max={-10} step={1} unit="dB" reset={-45} onChange={(v) => set({ gate: v }, false, "Noise gate")} onCommit={(v) => set({ gate: v }, true, "Noise gate")} />
        )}
      </Section>
      <button type="button" onClick={onExport} className="flex items-center gap-1.5 text-[11px] text-ink-3 hover:text-ink" title="Save this sound as a WAV, M4A or MP3 file">
        <Ico d={I.music} className="h-3.5 w-3.5" /> Export audio as a file…
      </button>
    </Section>
  );
}

function PictureSection({ p, items, patch, onCrop }: { p: EdProject; items: EdItem[]; patch: InspectorProps["patchItems"]; onCrop: (it: EdItem) => void }) {
  const q: Picture = items[0].pic ?? {};
  const { w: FW, h: FH } = outputSize(p);
  const [anchor, setAnchor] = useState<Anchor>("c");
  const lock = q.lock !== false;
  const geom = (it: EdItem) => {
    const nw = it.width || 1920;
    const nh = it.height || 1080;
    return { box: boxOf(placement(it, nw, nh, FW, FH)), base: baseBox(it, nw, nh, FW, FH), nw, nh };
  };
  const g0 = geom(items[0]);
  /** Changes the box of every selected picture (each from its own size) and keeps the result as picture fields. */
  const edit = (fn: (b: PicBox, it: EdItem) => PicBox, commit: boolean, label: string) =>
    patch(
      (it) => {
        if (it.kind !== "video" && it.kind !== "image") return {};
        const g = geom(it);
        const f = picFromBox(fn(g.box, it), g.base, FW, FH);
        return { pic: { ...it.pic, scale: f.scale, scaleY: f.scaleY, angle: f.angle, cx: f.cx, cy: f.cy } };
      },
      commit,
      label,
    );
  const maxSide = Math.max(FW, FH) * MAX_FACTOR;
  const setW = (w: number) => edit((b) => resizeTo(b, w, lock ? (b.h * w) / b.w : b.h, anchor, maxSide), true, "Size");
  const setH = (h: number) => edit((b) => resizeTo(b, lock ? (b.w * h) / b.h : b.w, h, anchor, maxSide), true, "Size");
  const set = (p: Partial<Picture>, commit: boolean, label: string) => patch((it) => (it.kind === "video" || it.kind === "image" ? { pic: { ...it.pic, ...p } } : {}), commit, label);
  const changed = !!(q.crop || q.flipH || q.flipV || q.rot90 || q.angle || q.scaleY !== undefined || (q.scale ?? 1) !== 1 || (q.cx ?? 0.5) !== 0.5 || (q.cy ?? 0.5) !== 0.5 || q.fill);
  return (
    <Section
      id="picture"
      title="Picture"
      extra={
        changed ? (
          <button type="button" className="text-[10.5px] text-ink-4 hover:text-ink" onClick={() => patch((it) => (it.kind === "video" || it.kind === "image" ? { pic: {} } : {}), true, "Reset picture")}>
            Reset
          </button>
        ) : null
      }
    >
      <div className="flex flex-wrap gap-1">
        <Toggle on={!!q.crop} onClick={() => onCrop(items[0])} title="Crop: 16:9, 9:16, 1:1, 4:3 or free (drag the corners)">
          Crop…
        </Toggle>
        <Toggle on={false} onClick={() => set({ rot90: (((q.rot90 ?? 0) + 270) % 360) as Picture["rot90"] }, true, "Turn")} title={editorTip("Turn 90° left")}>
          ⟲ 90°
        </Toggle>
        <Toggle on={false} onClick={() => set({ rot90: (((q.rot90 ?? 0) + 90) % 360) as Picture["rot90"] }, true, "Turn")} title={editorTip("Turn 90° right")}>
          ⟳ 90°
        </Toggle>
        <Toggle on={!!q.flipH} onClick={() => set({ flipH: !q.flipH }, true, "Flip")} title={editorTip("Flip horizontally", "Mirror")}>
          Flip ↔
        </Toggle>
        <Toggle on={!!q.flipV} onClick={() => set({ flipV: !q.flipV }, true, "Flip")} title={editorTip("Flip vertically", "Upside down")}>
          Flip ↕
        </Toggle>
      </div>
      <Seg
        value={q.fill ? "fill" : "fit"}
        onChange={(v) => set({ fill: v === "fill" }, true, v === "fill" ? "Fill frame" : "Fit frame")}
        options={[
          { v: "fit", label: "Fit (bars)", title: "Show all of the picture" },
          { v: "fill", label: "Fill (cut edges)", title: "Fill the frame, cutting what sticks out" },
        ]}
      />
      <div data-testid="pic-transform" className="space-y-1.5 rounded-md border border-line/60 p-1.5">
        <div className="flex items-end gap-1">
          <label className="min-w-0 flex-1 text-[10.5px] text-ink-3">
            Width (px)
            <NumberField value={Math.round(g0.box.w)} min={8} max={maxSide} step={1} digits={0} onChange={setW} aria-label="Picture width in px" testid="pic-w" className="mt-0.5 w-full rounded border border-line bg-surface-2 px-1.5 py-1 text-[12px] text-ink focus:border-accent focus:outline-none" />
          </label>
          <button
            type="button"
            aria-pressed={lock}
            aria-label="Keep proportions"
            data-testid="pic-lock-inspector"
            title={lock ? "Width and height change together (click to change them separately)" : "Width and height change separately (click to keep the proportions)"}
            onClick={() => set({ lock: lock ? false : undefined }, true, "Keep proportions")}
            className={cn("mb-0.5 grid h-7 w-7 shrink-0 place-items-center rounded border text-[12px]", lock ? "border-accent bg-accent/20 text-ink" : "border-line text-ink-3 hover:text-ink")}
          >
            {lock ? "=" : "≠"}
          </button>
          <label className="min-w-0 flex-1 text-[10.5px] text-ink-3">
            Height (px)
            <NumberField value={Math.round(g0.box.h)} min={8} max={maxSide} step={1} digits={0} onChange={setH} aria-label="Picture height in px" testid="pic-h" className="mt-0.5 w-full rounded border border-line bg-surface-2 px-1.5 py-1 text-[12px] text-ink focus:border-accent focus:outline-none" />
          </label>
        </div>
        <div className="flex items-center gap-2">
          <div className="grid grid-cols-3 gap-px rounded border border-line/70 p-px" role="radiogroup" aria-label="Stays in place when you type a size" title="The point of the picture that stays where it is when you type a width or height">
            {ANCHORS.map((a) => (
              <button
                key={a}
                type="button"
                role="radio"
                aria-checked={anchor === a}
                aria-label={`Anchor ${a}`}
                data-testid={`pic-anchor-${a}`}
                onClick={() => setAnchor(a)}
                className={cn("h-3.5 w-3.5 rounded-[2px]", anchor === a ? "bg-accent" : "bg-surface-4 hover:bg-line-3")}
              />
            ))}
          </div>
          <span className="text-[10.5px] leading-tight text-ink-4">stays in place when you type a size</span>
        </div>
        <div className="grid grid-cols-3 gap-1">
          <label className="text-[10.5px] text-ink-3">
            X (px)
            <NumberField value={Math.round(g0.box.cx)} min={-FW * 3} max={FW * 4} step={1} digits={0} onChange={(v) => edit((b) => ({ ...b, cx: v }), true, "Move")} aria-label="Picture centre X in px" testid="pic-x" className="mt-0.5 w-full rounded border border-line bg-surface-2 px-1.5 py-1 text-[12px] text-ink focus:border-accent focus:outline-none" />
          </label>
          <label className="text-[10.5px] text-ink-3">
            Y (px)
            <NumberField value={Math.round(g0.box.cy)} min={-FH * 3} max={FH * 4} step={1} digits={0} onChange={(v) => edit((b) => ({ ...b, cy: v }), true, "Move")} aria-label="Picture centre Y in px" testid="pic-y" className="mt-0.5 w-full rounded border border-line bg-surface-2 px-1.5 py-1 text-[12px] text-ink focus:border-accent focus:outline-none" />
          </label>
          <label className="text-[10.5px] text-ink-3">
            Turn (°)
            <NumberField value={Math.round((q.angle ?? 0) * 10) / 10} min={-360} max={360} step={1} digits={1} onChange={(v) => set({ angle: v || undefined }, true, "Turn")} aria-label="Picture angle in degrees" testid="pic-angle" className="mt-0.5 w-full rounded border border-line bg-surface-2 px-1.5 py-1 text-[12px] text-ink focus:border-accent focus:outline-none" />
          </label>
        </div>
        <div className="flex flex-wrap gap-1">
          <Toggle on={false} onClick={() => set({ scale: undefined, scaleY: undefined }, true, "Fit size")} title="Back to the size that fits the frame">
            Fit size
          </Toggle>
          <Toggle
            on={false}
            onClick={() =>
              edit((b, it) => {
                const w = (it.width || 1920) * (it.pic?.crop?.w ?? 1);
                const h = (it.height || 1080) * (it.pic?.crop?.h ?? 1);
                const turned = it.pic?.rot90 === 90 || it.pic?.rot90 === 270;
                return resizeTo(b, turned ? h : w, turned ? w : h, "c", maxSide);
              }, true, "Original size")
            }
            title="The picture at its own size, not scaled"
          >
            Original size
          </Toggle>
          <Toggle on={false} onClick={() => set({ scaleY: undefined }, true, "Keep proportions")} title="Make the height follow the width again">
            Square up
          </Toggle>
        </div>
      </div>
      <div className="flex flex-wrap gap-1">
        {(
          [
            ["Top left", 0.25, 0.25, 0.35],
            ["Top right", 0.75, 0.25, 0.35],
            ["Bottom left", 0.25, 0.75, 0.35],
            ["Bottom right", 0.75, 0.75, 0.35],
            ["Centre", 0.5, 0.5, 1],
          ] as [string, number, number, number][]
        ).map(([n, cx, cy, s]) => (
          <button
            key={n}
            type="button"
            className="rounded border border-line px-1.5 py-0.5 text-[10.5px] text-ink-3 hover:text-ink"
            onClick={() => {
              // Picture in picture corners keep a small margin.
              const m = s < 1 ? s / 2 + 0.02 : 0.5;
              set({ scale: s, cx: cx < 0.5 ? m : cx > 0.5 ? 1 - m : 0.5, cy: cy < 0.5 ? m : cy > 0.5 ? 1 - m : 0.5 }, true, "Picture in picture");
            }}
          >
            {n}
          </button>
        ))}
      </div>
      <PictureFades items={items} patch={patch} />
    </Section>
  );
}

function ClipFile({ clip, a, flushMs }: { clip: ClipMetadata; a: ClipActions; flushMs?: number }) {
  const [name, setName] = useState<string | null>(null);
  const [tag, setTag] = useState("");
  const [sure, setSure] = useState(false);
  const row = "flex w-full items-center gap-2 rounded px-1.5 py-1 text-left text-[11.5px] text-ink-2 hover:bg-surface-4 hover:text-ink";
  return (
    <Section id="clipfile" title="Clip file">
      <div className="flex items-center gap-1">
        <input
          value={name ?? clip.title}
          onChange={(e) => setName(e.target.value)}
          onBlur={() => {
            if (name !== null && name.trim() && name.trim() !== clip.title) a.rename(name.trim());
            setName(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") (e.target as HTMLInputElement).blur();
            if (e.key === "Escape") {
              setName(null);
              (e.target as HTMLInputElement).blur();
            }
          }}
          title="Rename the file"
          className="min-w-0 flex-1 rounded border border-line bg-surface-2 px-1.5 py-1 text-[12px] text-ink focus:border-accent focus:outline-none"
        />
        <button type="button" onClick={a.favorite} title={clip.favorite ? "Remove the star" : "Star this clip"} className={cn("grid h-7 w-7 place-items-center rounded", clip.favorite ? "text-amber-400" : "text-ink-4 hover:text-ink")}>
          <svg viewBox="0 0 16 16" className="h-4 w-4" fill={clip.favorite ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.4">
            <path d={I.star} />
          </svg>
        </button>
      </div>
      <div className="font-mono text-[10px] leading-relaxed text-ink-4" title={clip.path}>
        {clip.width}×{clip.height} · {Math.round(clip.fps)} fps · {formatBytes(clip.size_bytes)}
        {/* A clip that was just saved says so; how long the save took is no use to anyone. */}
        {typeof flushMs === "number" && <span className="ml-1 rounded bg-emerald-500/15 px-1 text-emerald-300">just saved</span>}
        <div className="truncate">{shownPath(clip.path)}</div>
      </div>
      <div className="flex flex-wrap items-center gap-1">
        {clip.tags.map((t) => (
          <span key={t} className="inline-flex items-center gap-1 rounded-full bg-surface-4 px-2 py-0.5 text-[10.5px] text-ink-2">
            {t}
            <button type="button" title={`Remove ${t}`} className="text-ink-4 hover:text-danger" onClick={() => a.tags(clip.tags.filter((x) => x !== t))}>
              ×
            </button>
          </span>
        ))}
        <input
          value={tag}
          placeholder="+ tag"
          onChange={(e) => setTag(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && tag.trim()) {
              if (!clip.tags.includes(tag.trim())) a.tags([...clip.tags, tag.trim()]);
              setTag("");
            }
          }}
          className="w-20 rounded border border-transparent bg-transparent px-1 text-[11px] text-ink-2 placeholder:text-ink-4 hover:border-line focus:border-accent focus:outline-none"
        />
      </div>
      <div className="-mx-1.5">
        <button type="button" className={row} onClick={a.splitFile} title="Cuts the file in two at the playhead, instantly and at the same quality">
          <Ico d={I.split} className="h-3.5 w-3.5" /> Split the file in two at the playhead
        </button>
        <button type="button" className={row} onClick={a.copyFile} title="Copies the original file (paste it in Discord or Explorer)">
          <Ico d={I.copy} className="h-3.5 w-3.5" /> Copy the original file
        </button>
        <button type="button" className={row} onClick={a.reveal}>
          <Ico d={I.folder} className="h-3.5 w-3.5" /> Show in folder
        </button>
        <button type="button" className={row} onClick={a.openExternal}>
          <Ico d={I.play} className="h-3.5 w-3.5" /> Play in the default player
        </button>
        {a.moveToLibrary && (
          <button type="button" className={row} onClick={a.moveToLibrary}>
            <Ico d={I.folder} className="h-3.5 w-3.5" /> Move to the Lastshot folder
          </button>
        )}
        {!sure ? (
          <button type="button" className={cn(row, "hover:text-danger")} onClick={() => setSure(true)}>
            <Ico d={I.trash} className="h-3.5 w-3.5" /> Discard this clip…
          </button>
        ) : (
          <div className="flex items-center gap-1 px-1.5 py-1 text-[11px]">
            <span className="flex-1 text-danger">{a.discardNote}</span>
            <button type="button" className="rounded bg-red-600 px-2 py-0.5 font-semibold text-white" onClick={a.discard}>
              Discard
            </button>
            <button type="button" className="rounded px-2 py-0.5 text-ink-3 hover:text-ink" onClick={() => setSure(false)}>
              Keep
            </button>
          </div>
        )}
      </div>
    </Section>
  );
}

/** A long path cut in the middle, so the folder start and the file name both show. */
const midCut = (t: string, max: number) => (t.length <= max ? t : `${t.slice(0, Math.ceil((max - 1) / 2))}…${t.slice(t.length - Math.floor((max - 1) / 2))}`);

export default function Inspector(P: InspectorProps) {
  const { p, sel } = P;
  const shapes = sel.filter((i) => i.kind === "shape" && i.shape).map((i) => i.shape!) as Shape[];
  const pics = sel.filter((i) => i.kind === "video" || i.kind === "image");
  const sounds = sel.filter((i) => i.kind === "audio" || (i.kind === "video" && i.hasAudio));
  const out = outputSize(p);
  const sizeKey = p.size === "auto" ? "auto" : `${p.size.w}x${p.size.h}`;
  const [customSize, setCustomSize] = useState(false);

  const header = sel.length === 0 ? "Project" : sel.length === 1 ? sel[0].name || "Item" : `${sel.length} items`;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="truncate border-b border-line px-3 py-2 text-[12px] font-semibold text-ink" title={header}>
        {header}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-6">
        {sel.length === 1 && (
          <Section id="timing" title="Timing">
            <TimeField label="Starts at" value={sel[0].start} fps={P.fps} onCommit={(t) => P.onMoveTo(sel[0].id, t)} />
            <TimeField
              label="Length"
              value={sel[0].duration}
              fps={P.fps}
              onCommit={(t) => P.onLength(sel[0].id, t)}
            />
            {sel[0].disabled && <p className="text-[11px] text-amber-300">This item is turned off (D turns it back on).</p>}
            {sel[0].missing && (
              <div className="space-y-1.5 rounded border border-danger/40 bg-danger/10 p-2">
                <p className="text-[11px] text-danger" title={shownPath(sel[0].path)}>
                  The file is missing: {midCut(shownPath(sel[0].path), 48)}
                </p>
                <div className="flex gap-1.5">
                  <button type="button" onClick={() => P.onRelink(sel[0])} className="rounded bg-accent px-2 py-1 text-[11px] font-medium text-white hover:opacity-90">
                    Find the file…
                  </button>
                  <button type="button" onClick={() => P.onRemoveMissing(sel[0])} className="rounded border border-line px-2 py-1 text-[11px] text-ink-2 hover:bg-surface-2">
                    Remove from the edit
                  </button>
                </div>
              </div>
            )}
          </Section>
        )}
        {(shapes.length > 0 || (sel.length === 0 && P.tool !== "select")) && (
          <Section id="style" title={shapes.length ? "Object" : "New objects"}>
            <StyleControls
              selected={shapes}
              style={P.style}
              onStyle={P.onStyle}
              tool={P.tool}
              arrange={P.arrange}
              keyFor={(l) => editorKey(l === "Delete" ? "Delete (leaves a gap)" : l)}
              onPatch={(fn, commit, label) => P.patchItems((it) => (it.shape ? { shape: { ...it.shape, ...fn(it.shape) } } : {}), commit, label)}
            />
          </Section>
        )}
        {pics.length > 0 && <PictureSection p={P.p} items={pics} patch={P.patchItems} onCrop={P.onCrop} />}
        {sel.some(hasSpeed) && <SpeedSection items={sel.filter(hasSpeed)} onSpeed={P.onSpeed} onFreeze={P.onFreeze} patch={P.patchItems} />}
        {sounds.length > 0 && <AudioSection items={sounds} patch={P.patchItems} onDetach={sounds.some((i) => i.kind === "video") ? P.onDetachAudio : undefined} onExport={P.onAudioExport} />}
        {sel.length === 0 && (
          <>
            <Section id="project" title="Output">
              <div className="text-[11px] text-ink-3">Size</div>
              <Seg
                value={customSize ? "custom" : sizeKey}
                onChange={(v) => {
                  if (v === "custom") return setCustomSize(true);
                  setCustomSize(false);
                  if (v === "auto") P.patchProject({ size: "auto" }, "Output size");
                  else {
                    const s = SIZES.find((x) => x.v === v)!;
                    P.patchProject({ size: { w: s.w, h: s.h } }, "Output size");
                  }
                }}
                options={[{ v: "auto", label: "Auto", title: "The first clip's size (after its crop)" }, ...SIZES.map((s) => ({ v: s.v, label: s.label, title: s.title })), { v: "custom", label: "Custom…" }]}
              />
              {(customSize || (p.size !== "auto" && !SIZES.some((s) => s.v === sizeKey))) && (
                <div className="flex items-center gap-1 text-[11px] text-ink-3">
                  <NumIn value={out.w} onCommit={(w) => P.patchProject({ size: { w, h: out.h } }, "Output size")} /> ×
                  <NumIn value={out.h} onCommit={(h) => P.patchProject({ size: { w: out.w, h } }, "Output size")} /> px
                </div>
              )}
              <div className="font-mono text-[10.5px] text-ink-4">
                {p.size === "auto" ? "Source size" : "Now"} {out.w}×{out.h} · {outputFps(p)} fps
              </div>
              {out.w > out.h && (
                <div className="flex flex-wrap gap-1.5">
                  <button type="button" onClick={P.onVerticalShort} data-testid="insp-vertical-short" className="rounded border border-accent/50 bg-accent/10 px-2 py-0.5 text-[11px] text-accent-fg hover:bg-accent/20" title="1080×1920 with a 9:16 window you drag over the picture, then export for Shorts, TikTok and Reels (Ctrl+Z undoes it)">
                    Make vertical short
                  </button>
                  <button type="button" onClick={P.onMakeVertical} className="rounded border border-line px-2 py-0.5 text-[11px] text-ink-2 hover:text-ink" title="9:16 at 1080×1920 with the whole picture fitted over a blurred copy of itself (Ctrl+Z undoes it)">
                    Vertical with blurred bars
                  </button>
                </div>
              )}
              <div className="text-[11px] text-ink-3">Background</div>
              <Seg
                value={p.bg?.kind ?? "black"}
                onChange={(v) => P.patchProject({ bg: v === "black" ? undefined : ({ kind: v, ...(v === "color" ? { color: p.bg?.color ?? "#1f2430" } : {}) } as Background) }, "Background")}
                options={[
                  { v: "black", label: "Black" },
                  { v: "blur", label: "Blurred", title: "The picture itself, blurred, fills the empty space (the 9:16 look)" },
                  { v: "color", label: "Colour" },
                ]}
              />
              {p.bg?.kind === "color" && (
                <label className="flex items-center gap-2 text-[11px] text-ink-3">
                  <input type="color" value={p.bg.color ?? "#1f2430"} onChange={(e) => P.patchProject({ bg: { kind: "color", color: e.target.value } }, "Background colour")} className="h-6 w-10 cursor-pointer rounded border border-line bg-transparent" aria-label="Background colour" />
                  <span className="font-mono">{p.bg.color ?? "#1f2430"}</span>
                </label>
              )}
              <div className="text-[11px] text-ink-3">Frame rate</div>
              <Seg
                value={p.fps}
                onChange={(v) => P.patchProject({ fps: v }, "Frame rate")}
                options={[
                  { v: "auto", label: "Auto", title: "The highest clip rate" },
                  { v: 24, label: "24", title: "Film" },
                  { v: 25, label: "25", title: "PAL" },
                  { v: 30, label: "30" },
                  { v: 50, label: "50" },
                  { v: 60, label: "60" },
                  { v: 120, label: "120" },
                ]}
              />
            </Section>
            {P.clip && P.clipActions && <ClipFile clip={P.clip} a={P.clipActions} flushMs={P.flushMs} />}
            {P.defaults && (
              <Section id="defaults" title="Editor defaults" defaultOpen={false}>
                <SecIn label="Picture length" value={P.defaults.stillSec} onCommit={P.defaults.setStillSec} title="How long a picture lasts when you add it" />
                <SecIn label="Object length" value={P.defaults.shapeSec} onCommit={P.defaults.setShapeSec} title="How long text, boxes and arrows show when you draw them" />
                <div className="text-[11px] text-ink-3">Track height</div>
                <Seg
                  value={P.defaults.rowSize}
                  onChange={P.defaults.setRowSize}
                  options={[
                    { v: "compact", label: "Compact" },
                    { v: "normal", label: "Normal" },
                    { v: "tall", label: "Tall" },
                  ]}
                  title="Tracks you have not resized by hand follow this"
                />
                <p className="text-[10.5px] text-ink-4">Drag the edge of the track names on the timeline to make them wider.</p>
              </Section>
            )}
            <Section id="tips" title="Tips" defaultOpen={false}>
              <ul className="list-disc space-y-1 pl-4 text-[11px] leading-snug text-ink-3">
                <li>Drag clips from the media list, your library or Explorer onto the timeline, where you want them.</li>
                <li>S or C splits at the playhead, Shift+Del closes the gap, Q / W trim to the playhead.</li>
                <li>A clip you drag stops against the clip it meets and never cuts it. Hold Ctrl while dropping to insert (the clip under it is cut and the rest moves along).</li>
                <li>Drag the yellow line on a clip for volume, the dots in its top corners for fades.</li>
                <li>T text, R box, A arrow, P pen, Shift+B pixelate: draw on the picture.</li>
                <li>Press ? for every shortcut.</li>
              </ul>
            </Section>
          </>
        )}
      </div>
    </div>
  );
}

function SecIn({ label, value, onCommit, title }: { label: string; value: number; onCommit: (v: number) => void; title: string }) {
  const [d, setD] = useState<string | null>(null);
  return (
    <label className="flex items-center justify-between gap-2 text-[11px] text-ink-3" title={title}>
      {label}
      <span className="flex items-center gap-1">
        <input
          value={d ?? String(value)}
          onChange={(e) => setD(e.target.value)}
          onFocus={(e) => e.target.select()}
          onBlur={() => {
            const n = Number(d);
            if (d !== null && Number.isFinite(n) && n >= 0.5 && n <= 600) onCommit(Math.round(n * 10) / 10);
            setD(null);
          }}
          onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
          className="w-14 rounded border border-line bg-surface-2 px-1.5 py-0.5 text-right font-mono text-[11px] text-ink focus:border-accent focus:outline-none"
        />
        s
      </span>
    </label>
  );
}

function NumIn({ value, onCommit }: { value: number; onCommit: (v: number) => void }) {
  const [d, setD] = useState<string | null>(null);
  return (
    <input
      value={d ?? String(value)}
      onChange={(e) => setD(e.target.value)}
      onBlur={() => {
        const n = Math.round(Number(d));
        if (d !== null && Number.isFinite(n) && n >= 16 && n <= 7680) onCommit(n);
        setD(null);
      }}
      onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
      className="w-16 rounded border border-line bg-surface-2 px-1.5 py-0.5 text-right font-mono text-[11px] text-ink focus:border-accent focus:outline-none"
    />
  );
}
