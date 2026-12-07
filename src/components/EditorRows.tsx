import NumberField from "./NumberField";
import { Choice, Row } from "./ui";
import { usePersist, writeEditorUi } from "../editor/ui";
import { recordStore } from "../lib/history/ops";

const D = { stillSec: 5, shapeSec: 4, rowSize: "normal", headW: 176 };
/** The same box as the other Settings number rows (Undo & history): a frame, so it reads as a value you can change. */
const FIELD = "w-20 rounded border border-line bg-app px-2 py-1 text-right font-mono text-[12px] text-ink outline-none focus:border-accent";
const ROW_WORDS = { compact: "Compact", normal: "Normal", tall: "Tall" };
/** Puts editor view settings through the store every editor follows (the panels re-read it at once). */
const put = (p: Record<string, unknown>) => Object.entries(p).forEach(([k, v]) => writeEditorUi(k, v));

/**
 * Settings → Editor: the editor's defaults. They live in the editor's own
 * view store (the same one its panels use), so a change here shows in every
 * open editor at once and in every window.
 */
export default function EditorRows() {
  const [stillSec] = usePersist<number>("stillSec", D.stillSec);
  const [shapeSec] = usePersist<number>("shapeSec", D.shapeSec);
  const [rowSize] = usePersist<string>("rowSize", D.rowSize);
  const [headW] = usePersist<number>("headW", D.headW);
  const changed = stillSec !== D.stillSec || shapeSec !== D.shapeSec || rowSize !== D.rowSize || headW !== D.headW;
  // Every row is one named step of the Settings history (card T14), replayed through the editor's store from any tab and after a restart (T18).
  const cur = { stillSec, shapeSec, rowSize, headW };
  const eput = (label: string, patch: Record<string, unknown>, words?: Record<string, string>) => recordStore("editor", label, cur, patch, put, words);
  return (
    <>
      <Row label="Picture length" hint="How long a picture lasts on the timeline when you add it.">
        <NumberField value={stillSec} min={0.5} max={600} step={0.5} digits={1} unit="s" aria-label="Picture length in seconds" className={FIELD} defaultValue={5} onChange={(n) => eput("Editor: picture length", { stillSec: n })} />
      </Row>
      <Row label="Object length" hint="How long text, boxes and arrows show when you draw them. You can drag their ends on the Overlay track afterwards.">
        <NumberField value={shapeSec} min={0.5} max={600} step={0.5} digits={1} unit="s" aria-label="Object length in seconds" className={FIELD} defaultValue={4} onChange={(n) => eput("Editor: object length", { shapeSec: n })} />
      </Row>
      <Row label="Track height" hint="Tracks you have not resized by hand follow this.">
        <Choice
          options={[
            { value: "compact", label: "Compact" },
            { value: "normal", label: "Normal" },
            { value: "tall", label: "Tall" },
          ]}
          value={rowSize}
          onPick={(v) => eput("Editor: track height", { rowSize: v }, ROW_WORDS)}
        />
      </Row>
      <Row label="Track name width" hint="The column of track names on the timeline. You can also drag its edge there; double-click the edge to reset.">
        <NumberField value={headW} min={96} max={360} step={8} digits={0} unit="px" aria-label="Track name width in px" className={FIELD} defaultValue={176} onChange={(n) => eput("Editor: track name width", { headW: n })} />
      </Row>
      <Row label="Reset the editor defaults" hint="Back to 5 s pictures, 4 s objects, normal tracks and the standard name width.">
        <button
          type="button"
          disabled={!changed}
          aria-label="Reset the editor defaults"
          onClick={() => eput("Reset the editor defaults", D)}
          className="rounded-lg border border-line bg-surface-2 px-3 py-1.5 text-[12px] font-medium text-ink-2 hover:border-line-3 hover:text-ink disabled:opacity-50"
        >
          Reset
        </button>
      </Row>
    </>
  );
}
