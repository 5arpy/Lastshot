import { useEffect, useMemo, useRef, useState } from "react";
import { Portal } from "../lib/layers";
import { usePopupLayer } from "./Popup";
import NumberField from "./NumberField";
import { useMenuKeys } from "../lib/menuKeys";
import { attachDismiss, openerNow, useFitInWindow } from "../lib/popupDismiss";
import { LIMIT_CHOICES, type ShareId, type ShareInput, type ShareRow, loadLimit, saveLimit, shareRows } from "../lib/share";
import { cn } from "../utils/cn";

/** What each row does; a host leaves out the verbs it cannot do (the row then says why). */
/** `channel` is the Discord channel of a Send row (its index in Settings, -1 = none set up). */
export type ShareOps = Partial<Record<ShareId, (limitMb: number, channel?: number) => void>>;

/**
 * The one Share menu: Copy, Shrink for Discord (with the size and frame it
 * will make, said before the click), Export, Make vertical short, GIF and
 * Copy caption. Every host (clip cards, the viewer header, the editor) opens
 * this same menu, so the words, the order and the numbers never differ.
 */
export default function ShareMenu({
  at,
  input,
  ops,
  settingsMb,
  onClose,
}: {
  at: { x: number; y: number };
  /** Called with the limit chosen in the menu (the facts and the rest do not change). */
  input: (limitMb: number) => ShareInput;
  ops: ShareOps;
  /** The Settings limit: the default of the limit chips. */
  settingsMb: number;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const [limit, setLimit] = useState(() => loadLimit(settingsMb));
  const [custom, setCustom] = useState(false);
  usePopupLayer(onClose, ref, true, { capture: true });
  const keys = useMenuKeys(ref, onClose);
  const opener = useRef<Element | null>(openerNow());
  useEffect(() => attachDismiss({ close: () => closeRef.current(), opener: opener.current }), []);
  useFitInWindow(ref, true, [limit, custom]);
  const rows = useMemo(() => shareRows(input(limit)), [input, limit]);
  const choices = useMemo(() => [...new Set<number>([settingsMb, ...LIMIT_CHOICES, limit])].sort((a, b) => a - b), [settingsMb, limit]);
  const pick = (v: number) => {
    if (!(v >= 1 && v <= 2000)) return;
    setLimit(v);
    saveLimit(v === settingsMb ? NaN : v);
  };

  return (
    <div
      ref={ref}
      role="menu"
      aria-label="Share"
      data-popup-layer=""
      data-testid="share-menu"
      onMouseDown={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={keys}
      style={{ left: at.x, top: at.y, maxHeight: window.innerHeight - 12 }}
      className="fixed z-[1000] w-[330px] overflow-y-auto rounded-lg border border-line-3 bg-surface-2 py-1 text-[12px] shadow-xl"
    >
      <div className="flex flex-wrap items-center gap-1 px-3 pb-1.5 pt-1" role="group" aria-label="Size limit">
        <span className="mr-1 text-[10.5px] text-ink-3">Limit</span>
        {choices.map((c) => (
          <button
            key={c}
            type="button"
            aria-pressed={limit === c && !custom}
            data-testid={`share-limit-${c}`}
            onClick={() => (setCustom(false), pick(c))}
            className={cn("rounded-md border px-1.5 py-0.5 font-mono text-[10.5px]", limit === c && !custom ? "border-accent bg-accent/15 text-accent-fg" : "border-line text-ink-3 hover:text-ink")}
            title={c === settingsMb ? "Your limit from Settings" : `${c} MB`}
          >
            {c} MB
          </button>
        ))}
        {custom ? (
          <span onKeyDownCapture={(e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onClose(); } }} onKeyDown={(e) => e.stopPropagation()}>
            <NumberField autoFocus value={limit} min={1} max={2000} step={1} digits={1} unit=" MB" defaultValue={settingsMb} aria-label="Largest file size in MB" testid="share-limit-custom" title="Any size: 25, 1.5 GB, 50*2" onChange={(v) => pick(Math.round(v * 10) / 10)} className="w-16 rounded border border-line bg-surface px-1 py-0.5 text-right font-mono text-[10.5px] text-ink focus:border-accent focus:outline-none" />
          </span>
        ) : (
          <button type="button" onClick={() => setCustom(true)} className="rounded-md border border-line px-1.5 py-0.5 text-[10.5px] text-ink-3 hover:text-ink" title="Type your own limit">
            …
          </button>
        )}
      </div>
      <div className="my-0.5 h-px bg-line" />
      {rows.map((r, i) => (
        <Row
          key={`${r.id}${r.channel ?? ""}`}
          row={r}
          sep={i === 2 || (r.id === "discord" && rows[i - 1]?.id !== "discord")}
          run={() => {
            onClose();
            ops[r.id]?.(limit, r.channel);
          }}
          missing={!ops[r.id]}
        />
      ))}
    </div>
  );
}

function Row({ row, run, missing, sep }: { row: ShareRow; run: () => void; missing: boolean; sep: boolean }) {
  if (missing) return null;
  return (
    <>
      {sep && <div className="my-1 h-px bg-line" />}
      <button
        type="button"
        role="menuitem"
        disabled={row.off}
        title={row.why ?? row.hint}
        data-testid={`share-${row.id}`}
        onClick={run}
        className="flex w-full flex-col gap-0.5 px-3 py-1.5 text-left outline-none hover:bg-surface-3 focus:bg-surface-3 disabled:opacity-40"
      >
        <span className="flex items-center justify-between gap-2">
          <span className="font-medium text-ink">{row.label}</span>
          {row.badge && (
            <span className={cn("shrink-0 rounded px-1.5 font-mono text-[10px] leading-[16px]", row.tone === "warn" ? "bg-amber-500/20 text-amber-300" : "bg-emerald-500/15 text-emerald-300")} data-testid={`share-badge-${row.id}`}>
              {row.badge}
            </span>
          )}
        </span>
        <span className="text-[10.5px] leading-snug text-ink-3">{row.hint}</span>
      </button>
    </>
  );
}

/**
 * The Share button: opens the Share menu under itself. `input` is read when
 * the menu opens and again when the limit changes (the facts of the clip on
 * show, or the part marked in the viewer).
 */
export function ShareButton({
  input,
  ops,
  settingsMb,
  className,
  label = "Share",
  title = "Share: copy, shrink for Discord, export, make a vertical short, GIF",
  testid = "share-button",
  children,
}: {
  input: (limitMb: number) => ShareInput;
  ops: ShareOps;
  settingsMb: number;
  className?: string;
  label?: string;
  title?: string;
  testid?: string;
  children?: React.ReactNode;
}) {
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  return (
    <>
      <button
        type="button"
        className={className}
        title={title}
        aria-haspopup="menu"
        aria-expanded={!!at}
        data-testid={testid}
        onClick={(e) => {
          e.stopPropagation();
          if (at) return setAt(null);
          const r = e.currentTarget.getBoundingClientRect();
          setAt({ x: Math.max(6, Math.min(window.innerWidth - 336, r.right - 330)), y: r.bottom + 4 });
        }}
        onDoubleClick={(e) => e.stopPropagation()}
      >
        {children ?? label}
      </button>
      {/* In the body: a card that fades its buttons out must not fade the menu with them. */}
      {at && (
        <Portal>
          <ShareMenu at={at} input={input} ops={ops} settingsMb={settingsMb} onClose={() => setAt(null)} />
        </Portal>
      )}
    </>
  );
}
