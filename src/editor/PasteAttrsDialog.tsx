import { useState } from "react";
import { Dialog } from "../components/Popup";
import { cn } from "../utils/cn";
import { ATTR_GROUPS, type AttrGroup, DEFAULT_PICK } from "./pasteAttrs";

/**
 * Paste attributes (like Premiere's): which of the copied clip's settings go
 * onto the selected clips. The last choice is remembered; Space on a box
 * ticks it, the Paste button pastes.
 */
export default function PasteAttrsDialog({ from, count, initial, onClose, onPaste }: { from: string; count: number; initial: AttrGroup[]; onClose: () => void; onPaste: (pick: AttrGroup[]) => void }) {
  const [pick, setPick] = useState<AttrGroup[]>(initial);
  const flip = (id: AttrGroup) => setPick((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  return (
    <Dialog title="Paste attributes" onClose={onClose} testid="paste-attrs" className="max-w-[360px]">
      <p className="mb-3 text-[12px] text-ink-3">
        From <span className="inline-block max-w-[200px] truncate align-bottom text-ink" title={from}>{from}</span> onto {count} selected item{count === 1 ? "" : "s"}.
      </p>
      <div className="grid gap-1">
        {ATTR_GROUPS.map((g) => (
          <label key={g.id} title={g.title} className="flex cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-[12.5px] text-ink-2 hover:bg-surface-2">
            <input type="checkbox" checked={pick.includes(g.id)} onChange={() => flip(g.id)} data-testid={`paste-attr-${g.id}`} className="accent-accent" />
            {g.label}
          </label>
        ))}
      </div>
      <div className="mt-4 flex items-center gap-2">
        <button type="button" onClick={() => setPick(DEFAULT_PICK)} className="text-[11.5px] text-ink-3 underline-offset-2 hover:text-ink hover:underline">
          Default choice
        </button>
        <button type="button" onClick={() => setPick(ATTR_GROUPS.map((g) => g.id))} className="text-[11.5px] text-ink-3 underline-offset-2 hover:text-ink hover:underline">
          All
        </button>
        <button type="button" onClick={() => setPick([])} className="text-[11.5px] text-ink-3 underline-offset-2 hover:text-ink hover:underline">
          None
        </button>
        {!pick.length && <span className="text-[11px] text-ink-4">Tick at least one</span>}
        <span className="flex-1" />
        <button type="button" onClick={onClose} className="rounded-md border border-line bg-surface-2 px-3 py-1.5 text-[12px] text-ink-2 hover:text-ink">
          Cancel
        </button>
        <button
          type="button"
          data-autofocus=""
          data-testid="paste-attrs-go"
          disabled={!pick.length}
          onClick={() => onPaste(pick)}
          className={cn("rounded-md bg-accent px-3 py-1.5 text-[12px] font-medium text-white hover:opacity-90", !pick.length && "opacity-50")}
        >
          Paste
        </button>
      </div>
    </Dialog>
  );
}
