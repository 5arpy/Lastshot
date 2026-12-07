/**
 * The viewer's side panel: one place for the files around the one on show.
 *
 * ONE list by default: the folder of the file on show, as a file manager
 * (Files itself, in its narrow layout: every file with its picture and
 * length, sort, rename, move, delete with undo, other folders one click up).
 * Next and Previous follow that list in its order, so there is nothing else
 * to look at. The user asked (2026-11-29) what the difference between the
 * Folder and the Playlist tab was: while the playlist only repeated the
 * folder there was none, so the second tab was confusing and is gone.
 *
 * A playlist of your own (added files from elsewhere, reordered, opened an
 * M3U, opened several files) is the one case with two lists: then two tabs,
 * "Folder" (browse and manage) and "Playlist" (what plays next), each saying
 * what it is, with a way back to the folder's order.
 * Its inner edge drags to any width (double-click: the default width; arrow
 * keys on the edge); it docks left or right; it is remembered. Dragging files
 * over a tab for a moment opens that tab (spring-loaded, like Explorer).
 * In a narrow window it floats over the picture instead of squeezing it.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { cn } from "../utils/cn";
import PopMenu from "../components/PopMenu";
import {
  modulePrefs,
  SIDE_DEFAULT,
  SIDE_MAX,
  SIDE_MIN,
  useModulePrefs,
} from "../fileview/prefs";

export interface SidePanelProps {
  /** The Folder tab's content (absent: the panel is the playlist only). */
  folder: ReactNode | null;
  folderLabel: string;
  /** The folder on show is not the one the file on show is in: its order is not the one Next uses (card playlist C13). */
  folderElsewhere?: boolean;
  playlist: ReactNode;
  count: number;
  /** Shuffle is on: the subtitles say the list plays shuffled. */
  shuffle?: boolean;
  /** The playlist is the user's own (not just the folder in its order): only then is it a tab of its own. */
  custom: boolean;
  /** Play the folder again (drops the user's own list; undoable in the list). */
  onFolderOrder?: () => void;
  /** Turn the folder into a playlist of its own (to reorder, add from elsewhere, save as M3U). */
  onMakeList?: () => void;
  /** Floats over the picture (a narrow window). */
  overlay: boolean;
  /** A narrow window: the panel still takes its room from the picture, but leaves it 240 px instead of 420. */
  narrow?: boolean;
  onClose: () => void;
  /** Keys that reach the panel unhandled (Space plays and pauses). */
  onKey?: (e: React.KeyboardEvent) => void;
  tip: (label: string, id: string) => string;
  className?: string;
}

export default function SidePanel(p: SidePanelProps) {
  const { side } = useModulePrefs();
  // Without a playlist of its own, the folder IS what plays: one list, no tabs.
  const tabs = !!p.folder && p.custom;
  const tab = !p.folder ? "queue" : !p.custom ? "folder" : side.tab;
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [live, setLive] = useState<number | null>(null);
  const spring = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(spring.current), []);
  const width = live ?? side.width;
  const right = side.dock !== "left";
  const setTab = (t: "folder" | "queue") => modulePrefs.setSide({ tab: t });

  const edgeDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const x0 = e.clientX;
    const w0 = side.width;
    let w = w0;
    const max = Math.min(SIDE_MAX, Math.max(SIDE_MIN, window.innerWidth - 240));
    const mv = (ev: PointerEvent) => {
      w = Math.round(
        Math.min(
          max,
          Math.max(SIDE_MIN, w0 + (right ? x0 - ev.clientX : ev.clientX - x0)),
        ),
      );
      setLive(w);
    };
    const up = () => {
      window.removeEventListener("pointermove", mv);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      setLive(null);
      modulePrefs.setSide({ width: w });
    };
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };
  const edgeKey = (e: React.KeyboardEvent) => {
    const d = e.key === "ArrowLeft" ? 1 : e.key === "ArrowRight" ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    const step = (e.shiftKey ? 80 : 20) * d * (right ? 1 : -1);
    modulePrefs.setSide({
      width: Math.min(SIDE_MAX, Math.max(SIDE_MIN, side.width + step)),
    });
  };

  const tabBtn = (t: "folder" | "queue", label: ReactNode, title: string) => (
    <button
      type="button"
      role="tab"
      aria-selected={tab === t}
      className={cn(
        "flex h-7 min-w-0 items-center gap-1 rounded-md px-2 text-[12px] transition-colors",
        tab === t
          ? "bg-surface-3 font-semibold text-ink"
          : "text-ink-3 hover:bg-surface-2 hover:text-ink",
      )}
      title={title}
      onClick={() => setTab(t)}
      onDragEnter={() => {
        window.clearTimeout(spring.current);
        if (tab !== t) spring.current = window.setTimeout(() => setTab(t), 450);
      }}
      onDragLeave={() => window.clearTimeout(spring.current)}
      data-testid={`viewer-side-tab-${t}`}
    >
      {label}
    </button>
  );

  const btn =
    "grid h-7 w-7 shrink-0 place-items-center rounded-md text-ink-3 transition-colors hover:bg-surface-2 hover:text-ink";
  return (
    <div
      className={cn(
        "relative flex min-h-0 shrink-0 flex-col bg-surface text-ink",
        // The width handle has a strip of its own (6 px, inside the border): it never lies over the list or its scrollbar.
        right
          ? "order-last border-l border-line pl-[6px]"
          : "order-first border-r border-line pr-[6px]",
        p.overlay &&
          cn(
            "absolute inset-y-0 z-30 shadow-2xl",
            right ? "right-0" : "left-0",
          ),
        p.className,
      )}
      style={{
        width: p.overlay
          ? Math.min(width, Math.max(SIDE_MIN, window.innerWidth - 48))
          : width,
        // Never wider than leaves the picture (and its bottom bar) 420 px.
        maxWidth: p.overlay ? "92%" : p.narrow ? "min(60%, calc(100% - 240px))" : "min(60%, calc(100% - 420px))",
        animation: "dock-in 140ms ease-out",
      }}
      onKeyDown={p.onKey}
      data-fv-side=""
      data-testid="viewer-side"
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Side panel width"
        aria-valuemin={SIDE_MIN}
        aria-valuemax={SIDE_MAX}
        aria-valuenow={width}
        tabIndex={0}
        title="Drag to resize · double-click: default width"
        className={cn(
          "absolute inset-y-0 z-20 w-[6px] cursor-col-resize outline-none hover:bg-accent/30 focus-visible:bg-accent/40",
          // Wholly outside the panel: it never lies over the list (a few px of the first column used to be the handle).
          right ? "-left-[6px]" : "-right-[6px]",
        )}
        onPointerDown={edgeDown}
        onDoubleClick={() => modulePrefs.setSide({ width: SIDE_DEFAULT })}
        onKeyDown={edgeKey}
        data-testid="viewer-side-edge"
      />
      <div
        className="flex h-10 shrink-0 items-center gap-0.5 border-b border-line px-1.5"
        role={tabs ? "tablist" : undefined}
        aria-label="Side panel"
      >
        {p.folder && !tabs && (
          <div className="flex min-w-0 items-center gap-1.5 px-1.5 text-[12px]" data-testid="viewer-side-title" title="The folder of the file on show. Next and Previous go through it in this order; a playlist of your own is one click away in ⋯">
            <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 shrink-0 fill-none stroke-current text-ink-3" strokeWidth="1.3" aria-hidden="true">
              <path d="M2 4.5A1 1 0 013 3.5h3l1.3 1.3H13a1 1 0 011 1V12a1 1 0 01-1 1H3a1 1 0 01-1-1z" />
            </svg>
            <span className="truncate font-semibold text-ink">{p.folderLabel || "Folder"}</span>
            <span className="shrink-0 text-[11px] text-ink-4" title={p.folderElsewhere ? "You are browsing another folder. Next and Previous stay in the folder of the clip on show." : undefined}>{p.folderElsewhere ? "browsing" :p.shuffle ? "Lastshot plays these shuffled" : "plays in this order"}</span>
          </div>
        )}
        {tabs &&
          tabBtn(
            "folder",
            <>
              <svg
                viewBox="0 0 16 16"
                className="h-3.5 w-3.5 shrink-0 fill-none stroke-current"
                strokeWidth="1.3"
                aria-hidden="true"
              >
                <path d="M2 4.5A1 1 0 013 3.5h3l1.3 1.3H13a1 1 0 011 1V12a1 1 0 01-1 1H3a1 1 0 01-1-1z" />
              </svg>
              <span className="truncate">{p.folderLabel || "Folder"}</span>
            </>,
            "Folder: browse and manage the files here (as in Clips). Double-click plays one.",
          )}
        {(tabs || !p.folder) && tabBtn(
          "queue",
          <>
            <svg
              viewBox="0 0 16 16"
              className="h-3.5 w-3.5 shrink-0 fill-none stroke-current"
              strokeWidth="1.3"
              aria-hidden="true"
            >
              <path d="M2 4h9M2 8h9M2 12h5M12 10v4l3-2z" />
            </svg>
            <span>Playlist</span>
          </>,
          p.folder ? "Playlist: your own list, what plays next. ⋯ › Back to the folder's order goes back." : "What plays next",
        )}
        <span className="flex-1" />
        <button
          type="button"
          className={btn}
          aria-label="Side panel options"
          title="Side panel: dock left or right, follow the file on show, width"
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            setMenu({ x: Math.max(8, r.right - 240), y: r.bottom + 4 });
          }}
          data-testid="viewer-side-more"
        >
          <svg
            viewBox="0 0 16 16"
            className="h-4 w-4 fill-current"
            aria-hidden="true"
          >
            <circle cx="3.5" cy="8" r="1.3" />
            <circle cx="8" cy="8" r="1.3" />
            <circle cx="12.5" cy="8" r="1.3" />
          </svg>
        </button>
        <button
          type="button"
          className={btn}
          onClick={p.onClose}
          title={p.tip("Close the playlist", "playlist")}
          aria-label="Close the playlist"
          data-testid="viewer-side-close"
        >
          <svg
            viewBox="0 0 10 10"
            className="h-2.5 w-2.5 stroke-current"
            strokeWidth="1.4"
            aria-hidden="true"
          >
            <path d="M2 2l6 6M8 2l-6 6" />
          </svg>
        </button>
      </div>
      <div className="relative flex min-h-0 flex-1 flex-col">
        {/* Both stay mounted: switching tabs keeps the folder's place and the playlist's scroll. */}
        {p.folder && (
          <div
            className={cn(
              "flex min-h-0 flex-1 flex-col",
              tab !== "folder" && "hidden",
            )}
          >
            {p.folder}
          </div>
        )}
        {/* Your own order and "Back to the folder's order" are said on the playlist's count row (one row less for the list). */}
        <div
          className={cn(
            "flex min-h-0 flex-1 flex-col",
            tab !== "queue" && "hidden",
          )}
        >
          {p.playlist}
        </div>
      </div>
      {menu && (
        <PopMenu
          at={menu}
          label="Side panel"
          items={[
            ...(p.folder && !p.custom && p.onMakeList
              ? [{ label: "Make a playlist of my own from this folder", run: p.onMakeList }, "-" as const]
              : []),
            ...(p.folder && p.custom && p.onFolderOrder ? [{ label: "Back to the folder's order", run: p.onFolderOrder }, "-" as const] : []),
            {
              label: `Dock on the right${right ? "  ✓" : ""}`,
              run: () => modulePrefs.setSide({ dock: "right" }),
            },
            {
              label: `Dock on the left${!right ? "  ✓" : ""}`,
              run: () => modulePrefs.setSide({ dock: "left" }),
            },
            "-",
            {
              label: `Folder follows the file on show${side.follow ? "  ✓" : ""}`,
              run: () => modulePrefs.setSide({ follow: !side.follow }),
            },
            {
              label: "Default width",
              run: () => modulePrefs.setSide({ width: SIDE_DEFAULT }),
              off: side.width === SIDE_DEFAULT,
            },
          ]}
          onClose={() => setMenu(null)}
        />
      )}
    </div>
  );
}
