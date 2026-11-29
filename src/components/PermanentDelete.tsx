import { useState } from "react";
import { Dialog } from "./Popup";
import { namesPreview } from "../lib/permDelete";

/**
 * The confirm popup for Shift+Delete (File Explorer's habit): names what goes
 * (one name, or "N items" and the first few), says it can't be undone, Delete
 * is the danger button. Cancel has the focus (a permanent delete is never the
 * default: Enter cancels, a deliberate click or Tab then Enter deletes); Esc,
 * the x and a click outside cancel; focus returns to where it was.
 */
export default function PermanentDelete({
  names,
  folders = 0,
  reason,
  onConfirm,
  onCancel,
}: {
  names: string[];
  /** Why this asks (a drive without a Recycle Bin), shown first. */
  reason?: string;
  /** How many of them are folders (their contents go too). */
  folders?: number;
  onConfirm: () => Promise<void> | void;
  onCancel: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const go = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await onConfirm();
    } finally {
      setBusy(false);
    }
  };
  const one = names.length === 1;
  const { shown, more } = namesPreview(names);
  return (
    <Dialog title={one ? "Delete permanently?" : `Delete ${names.length} items permanently?`} onClose={onCancel} testid="perm-delete" className="max-w-[420px]">
      <div>
        {reason && (
          <p className="mt-3 rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-[12px] text-warn" data-testid="perm-delete-reason">
            {reason}
          </p>
        )}
        <p className="mt-3 text-[13px] text-ink-2">
          {one ? (
            <>
              <span className="break-all font-medium text-ink">{names[0]}</span> will be deleted for good.
            </>
          ) : (
            <>These {names.length} items will be deleted for good:</>
          )}
        </p>
        {!one && (
          <ul className="mt-2 space-y-0.5 text-[12px] text-ink-2" data-testid="perm-delete-names">
            {shown.map((n, i) => (
              <li key={i} className="truncate">
                {n}
              </li>
            ))}
            {more > 0 && <li className="text-ink-3">and {more} more</li>}
          </ul>
        )}
        {folders > 0 && <p className="mt-2 text-[12px] text-ink-3">Everything inside {folders === 1 ? "the folder" : "the folders"} goes too.</p>}
        <p className="mt-2 text-[12px] font-medium text-danger">They skip the Recycle Bin. This can't be undone.</p>
        <div className="mt-4 flex justify-end gap-2">
          <button
            // Dialog focuses it on open: Enter right away cancels, Esc too.
            data-autofocus=""
            type="button"
            onClick={onCancel}
            data-testid="perm-delete-cancel"
            className="rounded-md border border-line bg-surface-2 px-3 py-1.5 text-[12px] text-ink-2 outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-accent"
          >
            Cancel
          </button>
          <button
            type="button"
            data-testid="perm-delete-go"
            disabled={busy}
            onClick={() => void go()}
            className="rounded-md bg-red-600 px-3 py-1.5 text-[12px] font-medium text-white outline-none hover:bg-red-500 focus-visible:ring-2 focus-visible:ring-red-300 disabled:opacity-60"
          >
            {busy ? "Deleting…" : "Delete"}
          </button>
        </div>
      </div>
    </Dialog>
  );
}
