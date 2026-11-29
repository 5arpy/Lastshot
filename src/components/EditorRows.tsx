import NumberField from "./NumberField";
import { Choice, Row } from "./ui";
import { usePersist } from "../editor/ui";

/**
 * Settings → Editor: the editor's defaults. They live in the editor's own
 * view store (the same one its panels use), so a change here shows in every
 * open editor at once and in every window.
 */
export default function EditorRows() {
  const [stillSec, setStillSec] = usePersist<number>("stillSec", 5);
  const [shapeSec, setShapeSec] = usePersist<number>("shapeSec", 4);
  const [rowSize, setRowSize] = usePersist<string>("rowSize", "normal");
  const [headW, setHeadW] = usePersist<number>("headW", 176);
  const changed = stillSec !== 5 || shapeSec !== 4 || rowSize !== "normal" || headW !== 176;
  return (
    <>
      <Row label="Picture length" hint="How long a picture lasts on the timeline when you add it.">
        <NumberField value={stillSec} min={0.5} max={600} step={0.5} digits={1} unit="s" aria-label="Picture length in seconds" onChange={setStillSec} />
      </Row>
      <Row label="Object length" hint="How long text, boxes and arrows show when you draw them. You can drag their ends on the Overlay track afterwards.">
        <NumberField value={shapeSec} min={0.5} max={600} step={0.5} digits={1} unit="s" aria-label="Object length in seconds" onChange={setShapeSec} />
      </Row>
      <Row label="Track height" hint="Tracks you have not resized by hand follow this.">
        <Choice
          options={[
            { value: "compact", label: "Compact" },
            { value: "normal", label: "Normal" },
            { value: "tall", label: "Tall" },
          ]}
          value={rowSize}
          onPick={setRowSize}
        />
      </Row>
      <Row label="Track name width" hint="The column of track names on the timeline. You can also drag its edge there; double-click the edge to reset.">
        <NumberField value={headW} min={96} max={360} step={8} digits={0} unit="px" aria-label="Track name width in px" onChange={setHeadW} />
      </Row>
      <Row label="Reset the editor defaults" hint="Back to 5 s pictures, 4 s objects, normal tracks and the standard name width.">
        <button
          type="button"
          disabled={!changed}
          onClick={() => {
            setStillSec(5);
            setShapeSec(4);
            setRowSize("normal");
            setHeadW(176);
          }}
          className="rounded-lg border border-line bg-surface-2 px-3 py-1.5 text-[12px] font-medium text-ink-2 hover:border-line-3 hover:text-ink disabled:opacity-50"
        >
          Reset
        </button>
      </Row>
    </>
  );
}
