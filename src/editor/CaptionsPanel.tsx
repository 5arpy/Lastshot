import { useState } from "react";
import { cn } from "../utils/cn";
import { parseTime, timecode } from "../timeline/view";
import { end } from "../timeline/model";
import { CAPTION_STYLES, type CaptionLook, type Caption, captionItem, captionsOf, fromCues, layoutCaption, lookOf, placeCaptions, splitByTime, toSrt } from "./captions";
import { type EdItem, type EdProject, exportRange, outputSize, overlayTrackId } from "./project";
import { Ico, I } from "./ui";
import { parseSubs } from "../viewer/subs";

/**
 * Captions: timed text blocks over the picture. Docked in the Inspector's place (never floating over
 * the picture): type or paste lines, import an .srt or .vtt, pick a style once for all of them, and
 * retime each by typing, by the playhead, or by dragging its object on the timeline.
 */
export default function CaptionsPanel({
  p,
  playhead,
  onApply,
  onSeek,
  onSelect,
  selected,
  onImport,
  onToast,
  onClose,
}: {
  p: EdProject;
  playhead: number;
  /** Commits a new project as one undo step. */
  onApply: (next: EdProject, label: string) => void;
  onSeek: (t: number) => void;
  onSelect: (id: string) => void;
  selected: ReadonlySet<string>;
  /** Picks an .srt / .vtt and returns its text (null: cancelled). */
  onImport: () => Promise<string | null>;
  onToast: (tone: "ok" | "info" | "warn" | "err", title: string, body?: string) => void;
  onClose: () => void;
}) {
  const frame = outputSize(p);
  const list = captionsOf(p);
  const look = lookOf(p);
  const [paste, setPaste] = useState("");
  const [pasting, setPasting] = useState(false);
  const [offset, setOffset] = useState("0");
  const r = exportRange(p);
  const trackFor = () => overlayTrackId(p);

  const addMany = (caps: Caption[], label: string, lk: CaptionLook = look) => {
    const tr = trackFor();
    if (!tr) return onToast("warn", "No overlay lane", "Add an overlay lane or unlock one.");
    const items = caps.map((c) => captionItem(c, lk, frame, tr));
    const res = placeCaptions(p, items);
    onApply(res.p, label);
    if (res.delayed) onToast("info", "Some captions moved later", `${res.delayed} overlapped other objects on every lane, so they start after them. Free a lane to put them exactly.`);
  };
  const addOne = () => {
    const len = Math.max(0.5, r.end || 5);
    const a = Math.min(playhead, Math.max(0, len - 0.5));
    addMany([{ id: "", start: a, end: Math.min(len, a + 2.5), text: "New caption" }], "Add a caption");
  };
  const change = (it: EdItem, patch: { text?: string; start?: number; end?: number }) => {
    const text = patch.text ?? it.caption?.text ?? "";
    const start = Math.max(0, patch.start ?? it.start);
    const stop = Math.max(start + 0.2, patch.end ?? end(it));
    const lk = it.caption ?? look;
    const shape = patch.text !== undefined ? { ...layoutCaption(text, lk, frame), id: it.id } : it.shape;
    const next = { ...it, start, duration: stop - start, shape, caption: { ...lk, text } };
    onApply({ ...p, tl: { ...p.tl, items: p.tl.items.map((x) => (x.id === it.id ? next : x)) } }, "Edit a caption");
  };
  const remove = (id: string) => onApply({ ...p, tl: { ...p.tl, items: p.tl.items.filter((x) => x.id !== id) } }, "Delete a caption");
  const restyle = (patch: Partial<CaptionLook>) => {
    if (!list.length) return;
    const lk = { ...look, ...patch };
    const items = p.tl.items.map((it) => (it.caption ? { ...it, shape: { ...layoutCaption(it.caption.text, lk, frame), id: it.id }, caption: { ...lk, text: it.caption.text } } : it));
    onApply({ ...p, tl: { ...p.tl, items } }, "Caption style");
  };
  const pasteGo = () => {
    // The part exported (in and out) when marked, else the whole edit: lines are shared over it by length.
    const a = r.end - r.start > 0.2 ? r.start : 0;
    const b = r.end - r.start > 0.2 ? r.end : Math.max(3, r.end);
    const caps = splitByTime(paste, a, b);
    if (!caps.length) return;
    addMany(caps, `Add ${caps.length} captions`);
    setPaste("");
    setPasting(false);
  };
  const importGo = async () => {
    const text = await onImport();
    if (text == null) return;
    const cues = parseSubs(text);
    const off = parseTime(offset, 0) ?? 0;
    const caps = fromCues(cues, off);
    if (!caps.length) return onToast("warn", "No captions in that file", cues.length ? "Every line ends before the clip starts at this shift." : "It is not an .srt or .vtt with timed lines.");
    addMany(caps, `Import ${caps.length} captions`);
    onToast("ok", `${caps.length} captions added`, "Drag them on the overlay lane to retime, or edit them here.");
  };
  const copySrt = () => {
    const text = toSrt(list.map((c) => ({ start: c.start, end: end(c), text: c.caption?.text ?? "" })));
    void navigator.clipboard?.writeText(text).then(
      () => onToast("ok", "Captions copied as .srt", "Paste into a text file named like the video to use them as subtitles."),
      () => onToast("err", "Could not copy"),
    );
  };

  return (
    <div className="flex h-full min-h-0 w-full flex-col text-[11.5px]" data-testid="captions-panel">
      <div className="flex h-9 shrink-0 items-center gap-1.5 border-b border-line px-3">
        <span className="text-[12px] font-semibold text-ink">Captions</span>
        <span className="text-[10.5px] text-ink-4">{list.length ? `${list.length} in this edit` : "timed text"}</span>
        <span className="flex-1" />
        <button type="button" onClick={onClose} className="grid h-6 w-6 place-items-center rounded text-ink-3 hover:bg-surface-2 hover:text-ink" title="Close the captions (the settings come back)" aria-label="Close captions">
          <Ico d={I.close} />
        </button>
      </div>
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
        <div>
          <div className="mb-1 text-[11px] text-ink-3">Style {list.length ? "(all captions)" : ""}</div>
          <div className="grid grid-cols-3 gap-1.5" role="radiogroup" aria-label="Caption style">
            {CAPTION_STYLES.map((s) => (
              <button
                key={s.id}
                type="button"
                role="radio"
                aria-checked={look.style === s.id}
                data-testid={`caption-style-${s.id}`}
                title={s.hint}
                onClick={() => restyle({ style: s.id })}
                className={cn("overflow-hidden rounded-lg border px-1 py-1.5 text-center", look.style === s.id ? "border-accent bg-accent/12" : "border-line bg-surface-2 hover:border-ink-4")}
              >
                <span
                  className="inline-block max-w-full truncate rounded px-1 text-[12px] leading-tight"
                  style={{
                    color: s.color,
                    background: s.fill ?? "#2a2d38",
                    fontFamily: s.font || undefined,
                    fontWeight: s.bold ? 700 : 400,
                    textTransform: s.upper ? "uppercase" : undefined,
                    WebkitTextStroke: s.outline ? "0.6px #000" : undefined,
                    textShadow: s.shadow ? "0 1px 2px rgba(0,0,0,.7)" : undefined,
                  }}
                >
                  Aa
                </span>
                <div className="mt-0.5 text-[10px] text-ink-3">{s.label}</div>
              </button>
            ))}
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <span className="text-[11px] text-ink-3">Place</span>
            {(["top", "middle", "bottom"] as const).map((pos) => (
              <button key={pos} type="button" onClick={() => restyle({ pos })} aria-pressed={look.pos === pos} className={cn("rounded-md border px-2 py-0.5 text-[11px] capitalize", look.pos === pos ? "border-accent bg-accent/15 text-accent-fg" : "border-line text-ink-2 hover:text-ink")}>
                {pos}
              </button>
            ))}
            <span className="ml-1 text-[11px] text-ink-3">Size</span>
            {[0.75, 1, 1.25, 1.5].map((k) => (
              <button key={k} type="button" onClick={() => restyle({ scale: k })} aria-pressed={look.scale === k} className={cn("rounded-md border px-1.5 py-0.5 font-mono text-[10.5px]", look.scale === k ? "border-accent bg-accent/15 text-accent-fg" : "border-line text-ink-2 hover:text-ink")}>
                {Math.round(k * 100)}%
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap gap-1.5">
          <button type="button" onClick={addOne} data-testid="caption-add" className="rounded-md bg-accent px-2.5 py-1 text-[11.5px] font-medium text-white hover:opacity-90" title="A caption at the playhead (2.5 s)">
            + Add at playhead
          </button>
          <button type="button" onClick={() => setPasting((v) => !v)} aria-expanded={pasting} data-testid="caption-paste-toggle" className="rounded-md border border-line bg-surface-2 px-2.5 py-1 text-[11.5px] text-ink-2 hover:text-ink" title="Paste your lines: they are shared over the edit by length, then you retime them">
            Paste lines…
          </button>
          <button type="button" onClick={() => void importGo()} data-testid="caption-import" className="rounded-md border border-line bg-surface-2 px-2.5 py-1 text-[11.5px] text-ink-2 hover:text-ink" title="Import an .srt or .vtt file as captions">
            Import .srt…
          </button>
        </div>
        {pasting && (
          <div className="space-y-1.5 rounded-lg border border-line bg-surface-2 p-2">
            <textarea
              value={paste}
              onChange={(e) => setPaste(e.target.value)}
              onKeyDown={(e) => e.stopPropagation()}
              rows={5}
              placeholder={"One caption per line.\nThey share the edit's length by how long each is."}
              aria-label="Caption lines"
              data-testid="caption-paste"
              className="w-full resize-y rounded border border-line bg-surface p-1.5 text-[11.5px] text-ink outline-none focus:border-accent"
            />
            <div className="flex items-center gap-2">
              <span className="text-[10.5px] text-ink-4">{paste.split("\n").filter((l) => l.trim()).length} lines over {r.end - r.start > 0.2 ? "the marked part" : "the edit"}</span>
              <span className="flex-1" />
              <button type="button" onClick={() => setPasting(false)} className="rounded px-2 py-0.5 text-ink-3 hover:text-ink">
                Cancel
              </button>
              <button type="button" disabled={!paste.trim()} onClick={pasteGo} data-testid="caption-paste-go" className="rounded-md bg-accent px-2.5 py-0.5 font-medium text-white disabled:opacity-50">
                Add
              </button>
            </div>
          </div>
        )}
        <label className="flex items-center gap-2 text-[10.5px] text-ink-4" title="Shifts an imported file: use -12 when the clip starts 12 s into the video the subtitles are for">
          Shift an imported file by
          <input value={offset} onChange={(e) => setOffset(e.target.value)} onKeyDown={(e) => e.stopPropagation()} aria-label="Shift in seconds" className="w-14 rounded border border-line bg-surface-2 px-1 py-0.5 text-right font-mono text-[10.5px] text-ink outline-none focus:border-accent" />s
        </label>

        {list.length === 0 ? (
          <div className="rounded-lg border border-dashed border-line px-3 py-4 text-center text-[11.5px] leading-relaxed text-ink-3" data-testid="captions-empty">
            No captions yet. Add one at the playhead, paste your lines, or import an .srt.
            <div className="mt-1 text-[10.5px] text-ink-4">Captions from speech are not built in; type them or import them from a tool you trust.</div>
          </div>
        ) : (
          <div className="space-y-1.5" data-testid="caption-list">
            {list.map((it) => (
              <Row key={`${it.id}:${it.caption?.text}:${it.start}:${it.duration}`} it={it} on={selected.has(it.id)} playhead={playhead} onSeek={onSeek} onSelect={onSelect} onChange={change} onRemove={remove} />
            ))}
          </div>
        )}
      </div>
      {list.length > 0 && (
        <div className="flex shrink-0 items-center gap-2 border-t border-line px-3 py-1.5 text-[11px]">
          <button type="button" onClick={copySrt} className="text-ink-3 underline-offset-2 hover:text-ink hover:underline" title="Copies the captions as .srt text">
            Copy as .srt
          </button>
          <span className="flex-1" />
          <button
            type="button"
            onClick={() => onApply({ ...p, tl: { ...p.tl, items: p.tl.items.filter((x) => !x.caption) } }, "Delete all captions")}
            className="text-ink-3 underline-offset-2 hover:text-danger hover:underline"
            title="Removes every caption (Ctrl+Z brings them back)"
          >
            Delete all
          </button>
        </div>
      )}
    </div>
  );
}

function Row({ it, on, playhead, onSeek, onSelect, onChange, onRemove }: { it: EdItem; on: boolean; playhead: number; onSeek: (t: number) => void; onSelect: (id: string) => void; onChange: (it: EdItem, p: { text?: string; start?: number; end?: number }) => void; onRemove: (id: string) => void }) {
  const [text, setText] = useState(it.caption?.text ?? "");
  const showing = playhead >= it.start - 1e-3 && playhead < end(it);
  const time = (label: string, v: number, set: (n: number) => void, tid: string) => (
    <input
      defaultValue={timecode(v)}
      key={v}
      aria-label={label}
      data-testid={tid}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
        if (e.key === "Escape") {
          (e.target as HTMLInputElement).value = timecode(v);
          (e.target as HTMLInputElement).blur();
        }
      }}
      onBlur={(e) => {
        const n = parseTime(e.target.value, v);
        if (n === null || Math.abs(n - v) < 1e-3) e.target.value = timecode(v);
        else set(n);
      }}
      className="w-[74px] rounded border border-line bg-surface px-1 py-0.5 text-right font-mono text-[10.5px] text-ink outline-none focus:border-accent"
    />
  );
  return (
    <div className={cn("rounded-lg border p-1.5", on || showing ? "border-accent/70 bg-accent/8" : "border-line bg-surface-2")} data-testid="caption-row" onPointerDown={() => onSelect(it.id)}>
      <div className="flex flex-wrap items-center gap-1">
        {time("Start", it.start, (n) => onChange(it, { start: n, end: Math.max(n + 0.2, end(it)) }), "caption-start")}
        <span className="text-ink-4">→</span>
        {time("End", end(it), (n) => onChange(it, { end: n }), "caption-end")}
        <button type="button" onClick={() => onChange(it, { start: playhead, end: Math.max(playhead + 0.2, end(it)) })} className="rounded px-1 text-[10px] text-ink-3 hover:text-ink" title="Start at the playhead" aria-label="Start at the playhead">
          ⇤ now
        </button>
        <button type="button" onClick={() => onChange(it, { end: Math.max(it.start + 0.2, playhead) })} className="rounded px-1 text-[10px] text-ink-3 hover:text-ink" title="End at the playhead" aria-label="End at the playhead">
          now ⇥
        </button>
        <span className="flex-1" />
        <button type="button" onClick={() => onSeek(it.start)} className="rounded px-1 text-ink-3 hover:text-ink" title="Show it: jump to its start" aria-label="Jump to the caption">
          ▶
        </button>
        <button type="button" onClick={() => onRemove(it.id)} className="rounded px-1 text-ink-3 hover:text-danger" title="Delete this caption" aria-label="Delete caption">
          ✕
        </button>
      </div>
      <textarea
        value={text}
        rows={Math.min(4, Math.max(1, text.split("\n").length))}
        aria-label="Caption text"
        data-testid="caption-text"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            (e.target as HTMLTextAreaElement).blur();
          }
          if (e.key === "Escape") {
            setText(it.caption?.text ?? "");
            (e.target as HTMLTextAreaElement).blur();
          }
        }}
        onBlur={() => text.trim() && text !== it.caption?.text && onChange(it, { text: text.trim() })}
        onFocus={() => onSeek(it.start)}
        className="mt-1 w-full resize-none rounded border border-line bg-surface p-1 text-[11.5px] text-ink outline-none focus:border-accent"
      />
    </div>
  );
}
