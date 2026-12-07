/**
 * The one colour control (A57): a swatch that opens a small panel with the
 * app's swatches, the last colours used, a typed colour (#ff8800, f80,
 * rgb(255, 136, 0)), copy, paste and reset. It never opens the system colour
 * dialog, which takes the focus away from a game in the hub, snip or Draw.
 * One pick is one change (`onChange` once), so one undo step.
 */
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { cn } from "../utils/cn";
import { attachDismiss, openerNow, useFitInWindow } from "../lib/popupDismiss";
import { parseColour, pushColour } from "./snipText";
import { CloseX, usePopupLayer } from "./Popup";
import { useStepUndo } from "./stepUndo";
import { Portal } from "../lib/layers";

const SWATCHES = ["#ff4d4f", "#ffc53d", "#52c41a", "#4096ff", "#b37feb", "#ffffff", "#111111"];
const RECENT_KEY = "lastshot.recentColours";

const readRecent = (): string[] => {
  try {
    const l = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
    return Array.isArray(l) ? l.filter((c) => typeof c === "string").slice(0, 12) : [];
  } catch {
    return [];
  }
};
const writeRecent = (hex: string) => {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(pushColour(readRecent(), hex, 10)));
  } catch {
    /* private mode: the list lasts until the page closes */
  }
};

export interface ColorFieldProps {
  value: string;
  onChange: (hex: string) => void;
  /** Reset goes here (and the panel shows the button). */
  defaultValue?: string;
  "aria-label": string;
  /** A custom button face (a dashed "+"): the swatch of the current colour by default. */
  children?: ReactNode;
  className?: string;
  /** On a surface that is dark in every theme. */
  onDark?: boolean;
  testid?: string;
}

export default function ColorField({ value, onChange, defaultValue, children, className, onDark, testid, ...rest }: ColorFieldProps) {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement | null>(null);
  const label = rest["aria-label"];
  const live = useRef({ value, onChange });
  live.current = { value, onChange };
  // In a Settings row a pick is one named step, with "Undo change" on its right-click (card T13, T17).
  const step = useStepUndo<string>({ kind: "colour", name: label, root: btn, apply: (v) => live.current.onChange(v), show: (v) => v });
  return (
    <>
      <button
        ref={btn}
        onContextMenu={step.onContextMenu}
        type="button"
        aria-label={label}
        title={`${label}. Click to pick, type or paste a colour.`}
        aria-haspopup="dialog"
        aria-expanded={open}
        data-testid={testid}
        onClick={() => setOpen((o) => !o)}
        className={cn(children ? "" : cn("h-6 w-8 shrink-0 rounded border", onDark ? "border-white/25" : "border-line"), className)}
        style={children ? undefined : { background: value }}
      >
        {children}
      </button>
      {open && <Panel anchor={btn} value={value} defaultValue={defaultValue} onDark={onDark} label={label} onPick={(c) => (writeRecent(c), step.around(live.current.value, c, () => onChange(c)))} onClose={() => setOpen(false)} />}
      {step.menu}
    </>
  );
}

function Panel({ anchor, value, defaultValue, onDark, label, onPick, onClose }: { anchor: { current: HTMLButtonElement | null }; value: string; defaultValue?: string; onDark?: boolean; label: string; onPick: (c: string) => void; onClose: () => void }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [text, setText] = useState(value);
  const [bad, setBad] = useState(false);
  const [recent] = useState(readRecent);
  const opener = useRef(openerNow());
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  usePopupLayer(onClose, ref, true, { capture: true });
  useEffect(() => attachDismiss({ close: () => closeRef.current(), opener: opener.current ?? anchor.current }), [anchor]);
  useFitInWindow(ref, true);
  const r = anchor.current?.getBoundingClientRect();
  const below = !r || r.bottom < window.innerHeight / 2;
  const style = r ? (below ? { left: Math.max(6, Math.min(r.left, window.innerWidth - 236)), top: r.bottom + 6 } : { left: Math.max(6, Math.min(r.left, window.innerWidth - 236)), bottom: window.innerHeight - r.top + 6 }) : { left: 8, top: 8 };
  const apply = (hex: string, close = true) => {
    onPick(hex);
    setText(hex);
    setBad(false);
    if (close) onClose();
  };
  const commit = () => {
    const c = parseColour(text);
    if (!c) return setBad(text.trim() !== "");
    apply(c);
  };
  const dot = (c: string) => (
    <button key={c} type="button" title={c} onClick={() => apply(c)} className={cn("h-5 w-5 rounded-full border-2", c.toLowerCase() === value.toLowerCase() ? (onDark ? "border-white" : "border-accent") : onDark ? "border-white/20" : "border-line")} style={{ background: c }} />
  );
  const btnCls = cn("rounded px-1.5 py-0.5 text-[11px]", onDark ? "bg-white/10 text-white/80 hover:bg-white/20" : "bg-surface-3 text-ink-2 hover:bg-surface-4");
  return (
    <Portal>
<div
      ref={ref}
      role="dialog"
      aria-label={`${label} panel`}
      data-popup-layer=""
      data-pop=""
      onMouseDown={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
      style={style}
      className={cn("fixed z-[1000] w-[228px] rounded-lg border p-2 text-[11px] shadow-2xl", onDark ? "border-white/10 bg-[#1c1e25] text-white" : "border-line-3 bg-surface-2 text-ink")}
    >
      <div className="-mt-1 mb-0.5 flex justify-end">
        <CloseX onClick={onClose} className="h-5 w-5" />
      </div>
      <div className="flex flex-wrap items-center gap-1">{SWATCHES.map(dot)}</div>
      {recent.length > 0 && (
        <div className="mt-1.5">
          <div className={onDark ? "mb-0.5 text-white/50" : "mb-0.5 text-ink-4"}>Recent</div>
          <div className="flex flex-wrap items-center gap-1">{recent.map(dot)}</div>
        </div>
      )}
      <div className="mt-2 flex items-center gap-1">
        <input
          autoFocus
          value={text}
          spellCheck={false}
          aria-label="Colour as hex or rgb"
          aria-invalid={bad || undefined}
          title="Type a colour: #ff8800, f80 or rgb(255, 136, 0), then Enter"
          onFocus={(e) => e.currentTarget.select()}
          onChange={(e) => (setText(e.target.value), setBad(false))}
          onKeyDown={(e) => {
            if (e.key === "Enter") commit();
          }}
          className={cn("w-[84px] rounded border px-1.5 py-1 font-mono outline-none", bad ? "border-red-400" : onDark ? "border-white/15 bg-black/40 text-white focus:border-white/40" : "border-line bg-surface text-ink focus:border-accent")}
        />
        <button type="button" className={btnCls} title="Copy the colour" onClick={() => void navigator.clipboard?.writeText(value).catch(() => undefined)}>
          Copy
        </button>
        <button
          type="button"
          className={btnCls}
          title="Paste a colour"
          onClick={() =>
            void navigator.clipboard
              ?.readText()
              .then((t) => {
                const c = parseColour(t);
                if (c) apply(c);
                else setBad(true);
              })
              .catch(() => undefined)
          }
        >
          Paste
        </button>
        {defaultValue && (
          <button type="button" className={btnCls} title={`Back to ${defaultValue}`} onClick={() => apply(defaultValue)}>
            Reset
          </button>
        )}
      </div>
      {bad && <div className="mt-1 text-red-400">Type a colour like #ff8800, f80 or rgb(255, 136, 0)</div>}
    </div>
</Portal>
  );
}
