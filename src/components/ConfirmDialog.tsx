import type { ReactNode } from "react";
import { Dialog } from "./Popup";

/**
 * The app's one confirm dialog. Cancel owns the focus, so Enter backs out; Esc,
 * the x and a click outside cancel too. The primary button names the act
 * ("Pop out 12 pictures", "Reset"), never "OK" or "Yes". `danger` makes it red.
 * Built on `Dialog`, like PermanentDelete (which keeps its own richer body).
 */
export default function ConfirmDialog({
  title,
  body,
  confirmLabel,
  cancelLabel = "Cancel",
  danger = false,
  busy = false,
  dontAsk,
  onConfirm,
  onCancel,
}: {
  title: string;
  body?: ReactNode;
  /** Names the act: "Pop out 12 pictures". */
  confirmLabel: string;
  cancelLabel?: string;
  /** Red primary for a destructive act. */
  danger?: boolean;
  /** The act is running: the primary is disabled. */
  busy?: boolean;
  /** A "don't ask again" checkbox under the text. */
  dontAsk?: { label: string; checked: boolean; onChange: (v: boolean) => void };
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <Dialog title={title} onClose={onCancel} testid="confirm-dialog" className="max-w-[420px]">
      {body != null && <div className="mt-3 text-[13px] text-ink-2">{body}</div>}
      {dontAsk && (
        <label className="mt-3 flex items-center gap-2 text-[12px] text-ink-3" data-testid="confirm-dont-ask">
          <input type="checkbox" checked={dontAsk.checked} onChange={(e) => dontAsk.onChange(e.target.checked)} />
          {dontAsk.label}
        </label>
      )}
      <div className="mt-4 flex justify-end gap-2">
        <button
          // Focused on open by Dialog: Enter right away cancels.
          data-autofocus=""
          type="button"
          onClick={onCancel}
          data-testid="confirm-cancel"
          className="rounded-md border border-line bg-surface-2 px-3 py-1.5 text-[12px] text-ink-2 outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-accent"
        >
          {cancelLabel}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={onConfirm}
          data-testid="confirm-go"
          className={
            danger
              ? "rounded-md bg-red-600 px-3 py-1.5 text-[12px] font-medium text-white outline-none hover:bg-red-500 focus-visible:ring-2 focus-visible:ring-red-300 disabled:opacity-60"
              : "rounded-md bg-accent px-3 py-1.5 text-[12px] font-medium text-white outline-none hover:opacity-90 focus-visible:ring-2 focus-visible:ring-accent-fg disabled:opacity-60"
          }
        >
          {confirmLabel}
        </button>
      </div>
    </Dialog>
  );
}
