import { useEffect, useState } from "react";
import { Choice, Row, Toggle } from "./ui";
import NumberField from "./NumberField";
import { DEFAULT_SUB_STYLE, SUB_FONTS, SUB_PRESETS, applyPreset, onSubStyleChange, readSubPrefs, readSubStyle, writeSubPrefs, writeSubStyle, type SubEdge, type SubStyle } from "../viewer/subStyle";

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
  const set = (p: Partial<SubStyle>) => writeSubStyle({ ...readSubStyle(), ...p });
  const num = (label: string, value: number, min: number, max: number, step: number, key: keyof SubStyle) => (
    <NumberField aria-label={label} value={value} min={min} max={max} step={step} digits={step < 1 ? 1 : 0} defaultValue={DEFAULT_SUB_STYLE[key] as number} onChange={(n) => set({ [key]: n } as Partial<SubStyle>)} className={NF} />
  );
  const color = (label: string, value: string, key: keyof SubStyle) => (
    <input type="color" aria-label={label} title={label} value={value} onChange={(e) => set({ [key]: e.target.value } as Partial<SubStyle>)} className="h-7 w-10 cursor-pointer rounded border border-line bg-transparent p-0" />
  );
  return (
    <>
      <Row label="Subtitles: show them when a video has them" hint="Subtitles next to a video, in a Subs folder or inside the file show at once. V turns them off for one video.">
        <Toggle on={pf.on} onClick={() => writeSubPrefs({ ...readSubPrefs(), on: !pf.on })} label="Show subtitles when a video has them" />
      </Row>
      <Row label="Subtitles: use my style instead of the file's" hint="A styled file (.ass or an ASS track in an MKV) is shown as its author set it: fonts, colours, positions. Turn this on to show every file with the style below, in the box you can move and resize.">
        <Toggle on={s.override} onClick={() => set({ override: !s.override })} label="Use my style instead of the file's own" />
      </Row>
      <Row label="Subtitles: look (preset)" hint="Starting points; every value below can be changed after.">
        <div className="flex flex-wrap gap-1.5">
          {SUB_PRESETS.map((p) => (
            <button
              key={p.id}
              type="button"
              className="rounded-md border border-line px-2.5 py-1 text-[12px] text-ink-2 hover:border-line-3 hover:text-ink"
              onClick={() => {
                writeSubStyle(applyPreset(readSubStyle(), p));
                if (p.size) writeSubPrefs({ ...readSubPrefs(), size: p.size });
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
          onChange={(e) => set({ font: e.target.value })}
          className="h-7 w-48 rounded border border-line bg-transparent px-2 text-[12px] text-ink placeholder:text-ink-4"
        />
        <datalist id="settings-sub-fonts">
          {SUB_FONTS.map((f) => (
            <option key={f} value={f} />
          ))}
        </datalist>
      </Row>
      <Row label="Subtitles: text size" hint="Percent of the usual size (Ctrl+wheel and the size menu items change it too).">
        <NumberField aria-label="Subtitle text size" value={pf.size} min={30} max={400} step={5} unit="%" defaultValue={100} onChange={(n) => writeSubPrefs({ ...readSubPrefs(), size: n })} className={NF} />
      </Row>
      <Row label="Subtitles: bold and italic">
        <div className="flex items-center gap-3 text-[12px] text-ink-2">
          <label className="flex items-center gap-1.5">
            <Toggle on={s.bold} onClick={() => set({ bold: !s.bold })} label="Bold" /> Bold
          </label>
          <label className="flex items-center gap-1.5">
            <Toggle on={s.italic} onClick={() => set({ italic: !s.italic })} label="Italic" /> Italic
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
          onPick={(v) => set({ edge: v as SubEdge })}
        />
        {num("Subtitle edge width", s.edgeW, 0, 12, 0.5, "edgeW")}
        {color("Subtitle edge colour", s.edgeColor, "edgeColor")}
      </Row>
      <Row label="Subtitles: background box" hint="A box behind the lines: colour, how see-through, padding and rounded corners.">
        <Toggle on={s.bg} onClick={() => set({ bg: !s.bg })} label="Subtitle background box" />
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
        <button type="button" disabled={!s.box} className="rounded-md border border-line px-2.5 py-1 text-[12px] text-ink-2 hover:border-line-3 hover:text-ink disabled:opacity-40" onClick={() => set({ box: null })}>
          Back to the usual place
        </button>
      </Row>
    </>
  );
}
