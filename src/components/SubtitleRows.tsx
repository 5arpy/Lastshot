import { useEffect, useRef, useState } from "react";
import ColorField from "./ColorField";
import { Choice, Row, Toggle } from "./ui";
import NumberField from "./NumberField";
import { recordStore } from "../lib/history/ops";
import { DEFAULT_SUB_STYLE, SUB_FONTS, SUB_PRESETS, applyPreset, onSubStyleChange, readSubPrefs, readSubStyle, writeSubPrefs, writeSubStyle, type SubEdge, type SubStyle } from "../viewer/subStyle";

const EDGE_WORDS = { none: "None", outline: "Outline", shadow: "Shadow", glow: "Glow" };
const NF = "h-7 w-16 rounded border border-line bg-transparent px-1.5 text-[12px] text-ink";

/**
 * Settings: how subtitles look. The same values as the viewer's Subtitle style panel (Shift+V);
 * a styled file (.ass) keeps its own look unless "use my style instead" is on.
 */
export default function SubtitleRows() {
  const [s, setS] = useState<SubStyle>(readSubStyle);
  const [pf, setPf] = useState(readSubPrefs);
  useEffect(
    () =>
      onSubStyleChange(() => {
        setS(readSubStyle());
        setPf(readSubPrefs());
      }),
    [],
  );
  // Every row is one named step of the Settings history (card T14), replayed through the one subtitle store (look + on/size)
  // from any tab and after a restart (T18). The rows read the store fresh: a step written just before still counts.
  const now = (): Record<string, unknown> => ({ ...readSubStyle(), on: readSubPrefs().on, size: readSubPrefs().size });
  const sput = (label: string, patch: Record<string, unknown>, words?: Record<string, string>) =>
    recordStore("sub", label, now(), patch, (p) => {
      const { on, size, ...style } = p;
      if (Object.keys(style).length) writeSubStyle({ ...readSubStyle(), ...style });
      if (on !== undefined || size !== undefined) writeSubPrefs({ ...readSubPrefs(), ...(on !== undefined ? { on: on as boolean } : {}), ...(size !== undefined ? { size: size as number } : {}) });
    }, words);
  // The font box puts every key at once (the viewer shows it live) and is one step when it ends: Enter or a click away; Esc puts the font back.
  const fontFrom = useRef<string | null>(null);
  const fontDone = () => {
    const from = fontFrom.current;
    fontFrom.current = null;
    if (from !== null) recordStore("sub", "Subtitles: font", { font: from }, { font: readSubStyle().font }, () => {}, { "": "App font" });
  };
  const num = (label: string, value: number, min: number, max: number, step: number, key: keyof SubStyle) => (
    <NumberField aria-label={label} value={value} min={min} max={max} step={step} digits={step < 1 ? 1 : 0} defaultValue={DEFAULT_SUB_STYLE[key] as number} onChange={(n) => sput(`Subtitles: ${label.replace(/^Subtitle /, "").toLowerCase()}`, { [key]: n })} className={NF} />
  );
  const color = (label: string, value: string, key: keyof SubStyle) => (
    <ColorField aria-label={label} value={value} defaultValue={DEFAULT_SUB_STYLE[key] as string} onChange={(c) => sput(`Subtitles: ${label.replace(/^Subtitle /, "").toLowerCase()}`, { [key]: c })} className="h-7 w-10 shrink-0 rounded border border-line" />
  );
  return (
    <>
      <Row label="Subtitles: show them when a video has them" hint="Subtitles next to a video, in a Subs folder or inside the file show at once. V turns them off for one video.">
        <Toggle on={pf.on} onClick={() => sput("Subtitles: show them when a video has them", { on: !pf.on })} label="Show subtitles when a video has them" />
      </Row>
      <Row label="Subtitles: use my style instead of the file's" hint="A styled file (.ass or an ASS track in an MKV) is shown as its author set it: fonts, colours, positions. Turn this on to show every file with the style below, in the box you can move and resize.">
        <Toggle on={s.override} onClick={() => sput("Subtitles: use my style instead of the file's", { override: !s.override })} label="Use my style instead of the file's own" />
      </Row>
      <Row label="Subtitles: look (preset)" hint="Starting points; every value below can be changed after.">
        <div className="flex flex-wrap gap-1.5">
          {SUB_PRESETS.map((p) => (
            <button
              key={p.id}
              type="button"
              className="rounded-md border border-line px-2.5 py-1 text-[12px] text-ink-2 hover:border-line-3 hover:text-ink"
              onClick={() => {
                // One step for the whole look and its size (R23, I11), named by the preset.
                const look = applyPreset(readSubStyle(), p) as unknown as Record<string, unknown>;
                sput(`Subtitles: ${p.label} look`, p.size ? { ...look, size: p.size } : look);
              }}
            >
              {p.label}
            </button>
          ))}
        </div>
      </Row>
      <Row label="Subtitles: font" hint="Any installed font; empty is the app's font. Fonts attached inside an MKV are used for that video's styled subtitles.">
        <input
          list="settings-sub-fonts"
          value={s.font}
          placeholder="App font"
          aria-label="Subtitle font"
          onFocus={() => (fontFrom.current = readSubStyle().font)}
          onChange={(e) => {
            if (fontFrom.current === null) fontFrom.current = readSubStyle().font;
            writeSubStyle({ ...readSubStyle(), font: e.target.value });
          }}
          onBlur={fontDone}
          onKeyDown={(e) => {
            if (e.key === "Enter") (fontDone(), (fontFrom.current = readSubStyle().font));
            else if (e.key === "Escape" && fontFrom.current !== null && fontFrom.current !== readSubStyle().font) {
              // Esc 1 puts the font back (no step); the next Esc goes to the layer.
              e.preventDefault();
              e.stopPropagation();
              writeSubStyle({ ...readSubStyle(), font: fontFrom.current });
            }
          }}
          className="h-7 w-48 rounded border border-line bg-transparent px-2 text-[12px] text-ink placeholder:text-ink-4"
        />
        <datalist id="settings-sub-fonts">
          {SUB_FONTS.map((f) => (
            <option key={f} value={f} />
          ))}
        </datalist>
      </Row>
      <Row label="Subtitles: text size" hint="Percent of the usual size (Ctrl+wheel and the size menu items change it too).">
        <NumberField aria-label="Subtitle text size" value={pf.size} min={30} max={400} step={5} unit="%" defaultValue={100} onChange={(n) => sput("Subtitles: text size", { size: n })} className={NF} />
      </Row>
      <Row label="Subtitles: bold and italic">
        <div className="flex items-center gap-3 text-[12px] text-ink-2">
          <label className="flex items-center gap-1.5">
            <Toggle on={s.bold} onClick={() => sput("Subtitles: bold", { bold: !s.bold })} label="Bold" /> Bold
          </label>
          <label className="flex items-center gap-1.5">
            <Toggle on={s.italic} onClick={() => sput("Subtitles: italic", { italic: !s.italic })} label="Italic" /> Italic
          </label>
        </div>
      </Row>
      <Row label="Subtitles: text colour">{color("Subtitle text colour", s.color, "color")}</Row>
      <Row label="Subtitles: edge" hint="Outline, shadow or glow around the letters, with its width and colour.">
        <Choice
          options={[
            { value: "none", label: "None" },
            { value: "outline", label: "Outline" },
            { value: "shadow", label: "Shadow" },
            { value: "glow", label: "Glow" },
          ]}
          value={s.edge}
          onPick={(v) => sput("Subtitles: edge", { edge: v as SubEdge }, EDGE_WORDS)}
        />
        {num("Subtitle edge width", s.edgeW, 0, 12, 0.5, "edgeW")}
        {color("Subtitle edge colour", s.edgeColor, "edgeColor")}
      </Row>
      <Row label="Subtitles: background box" hint="A box behind the lines: colour, how see-through, padding and rounded corners.">
        <Toggle on={s.bg} onClick={() => sput("Subtitles: background box", { bg: !s.bg })} label="Subtitle background box" />
        {s.bg && (
          <>
            {color("Subtitle box colour", s.bgColor, "bgColor")}
            {num("Subtitle box opacity (%)", s.bgOpacity, 0, 100, 5, "bgOpacity")}
            {num("Subtitle box padding", s.bgPad, 0, 40, 1, "bgPad")}
            {num("Subtitle box rounding", s.bgRadius, 0, 40, 1, "bgRadius")}
          </>
        )}
      </Row>
      <Row label="Subtitles: place" hint="Move and resize the subtitle box in the viewer (Shift+V, Move and resize; Alt+drag moves it any time). It is remembered for every video.">
        <button type="button" disabled={!s.box} className="rounded-md border border-line px-2.5 py-1 text-[12px] text-ink-2 hover:border-line-3 hover:text-ink disabled:opacity-40" onClick={() => sput("Subtitles: back to the usual place", { box: null })}>
          Back to the usual place
        </button>
      </Row>
    </>
  );
}
