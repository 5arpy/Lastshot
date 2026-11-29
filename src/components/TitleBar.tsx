import { useEffect, useState, type ReactNode } from "react";
import { lastshot } from "../lib/bridge";
import { withKeys } from "../lib/shortcuts";
import { cn } from "../utils/cn";

interface Props {
  /** The tab strip with its + button (row 1 holds only tabs and the window buttons, like Chrome). */
  tabs?: ReactNode;
  /**
   * A window of tabs dragged out of the main one: its close button sends the
   * tabs back to the main window (no tray, no quit here).
   */
  onCloseWindow?: () => void;
  /** Opens the help menu (keyboard shortcuts, interface size…) under the "?" button. */
  onHelp?: (at: { x: number; y: number }) => void;
  /** Right-click on the empty title bar (new tab, reopen, search tabs). */
  onEmptyMenu?: (at: { x: number; y: number }) => void;
  /** Middle-click on the empty title bar: a new tab at the end (Chrome). */
  onEmptyMiddle?: () => void;
}

const winBtn = "grid h-full w-[46px] place-items-center text-ink-3 transition-colors hover:bg-surface-2 hover:text-ink";

/**
 * Row 1 of the window, like Chrome and Edge: the tabs and their + button,
 * free space to drag the window by (double-click maximises), then ? and the
 * window buttons. Everything else (back, forward, the address bar, the
 * tools) is on the toolbar under it (TabToolbar).
 */
export default function TitleBar({ tabs, onCloseWindow, onHelp, onEmptyMenu, onEmptyMiddle }: Props) {
  const [maxed, setMaxed] = useState(false);
  useEffect(() => {
    let off: (() => void) | undefined;
    let alive = true;
    void lastshot.watchMaximized(setMaxed).then((u) => (alive ? (off = u) : u()));
    return () => {
      alive = false;
      off?.();
    };
  }, []);
  const empty = (e: React.MouseEvent | React.PointerEvent) => !(e.target as HTMLElement).closest(".no-drag");
  return (
    <header
      className="drag-region relative z-20 flex h-[38px] shrink-0 select-none items-stretch bg-chrome"
      onPointerDown={(e) => {
        if (!empty(e) || e.button !== 0 || e.detail > 1) return;
        void lastshot.startDragging();
      }}
      onDoubleClick={(e) => {
        if (!empty(e)) return;
        void lastshot.toggleMaximize();
      }}
      onAuxClick={(e) => {
        if (e.button === 1 && empty(e) && onEmptyMiddle) {
          e.preventDefault();
          onEmptyMiddle();
        }
      }}
      onMouseDown={(e) => {
        if (e.button === 1) e.preventDefault();
      }}
      onContextMenu={(e) => {
        if (!empty(e) || !onEmptyMenu) return;
        e.preventDefault();
        onEmptyMenu({ x: e.clientX, y: e.clientY });
      }}
      data-testid="titlebar"
    >
      {/* Tabs (they shrink, then scroll), then free space to drag the window by. */}
      <div className="flex min-w-0 flex-1 items-end pl-2">{tabs}</div>
      <div className="h-full w-10 shrink-0" aria-hidden="true" />

      <div className="no-drag flex shrink-0 items-stretch">
        {onHelp && (
          <button
            type="button"
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              onHelp({ x: r.right - 256, y: r.bottom + 4 });
            }}
            className={cn(winBtn, "w-10 text-[13px] font-semibold")}
            title={withKeys("Help (shortcuts, interface size)", "global", "cheat-sheet")}
            aria-label="Help"
            data-testid="titlebar-help"
          >
            ?
          </button>
        )}
        <button onClick={() => void lastshot.minimize()} className={winBtn} title="Minimise (Win+Down)" aria-label="Minimise" data-testid="win-min">
          <svg className="h-3 w-3" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.1">
            <line x1="1.5" y1="6" x2="10.5" y2="6" />
          </svg>
        </button>
        <button onClick={() => void lastshot.toggleMaximize()} className={winBtn} title={maxed ? "Restore (Win+Down)" : "Maximise (Win+Up)"} aria-label={maxed ? "Restore" : "Maximise"} data-testid="win-max">
          <svg className="h-3 w-3" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.1">
            {maxed ? (
              <>
                <rect x="1.5" y="3.5" width="7" height="7" rx="1" />
                <path d="M3.5 3.5V2.5a1 1 0 0 1 1-1h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-1" />
              </>
            ) : (
              <rect x="1.5" y="1.5" width="9" height="9" rx="1" />
            )}
          </svg>
        </button>
        <button
          onClick={() => (onCloseWindow ? onCloseWindow() : void lastshot.hideToTray())}
          className={cn(winBtn, "hover:bg-[#c42b1c] hover:text-white")}
          title={onCloseWindow ? "Close window (its tabs go back to the main window)" : "Hide to tray (Lastshot keeps running)"}
          aria-label={onCloseWindow ? "Close window" : "Hide to tray"}
          data-testid="win-close"
        >
          <svg className="h-3 w-3" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.1">
            <line x1="1.5" y1="1.5" x2="10.5" y2="10.5" />
            <line x1="10.5" y1="1.5" x2="1.5" y2="10.5" />
          </svg>
        </button>
      </div>
    </header>
  );
}
