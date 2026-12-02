/**
 * The one seam between the free app and Lastshot Pro (open core).
 *
 * `import pro from "lastshot-pro"` resolves (vite.config.ts alias) to
 * `src/pro/index.ts` when built with `VITE_PRO=1` (or `VITE_PRO_BOARD=1`),
 * and to `src/popout/no-pro.ts` otherwise, so a free build never sees Pro code
 * and builds fine when `src/pro/` is missing. Both export a `ProModule`.
 */
import type { ComponentType } from "react";
import type { Frame, FrameCmd } from "./frames";
import type { AppSettings, BarState, EngineStats, MonitorInfo } from "../lib/types";
import type { Change, GuardSettings } from "../lib/devices";
import type { IndexDrive, IndexStatus, PcResult } from "../lib/files";

export interface FrameBodyProps {
  frame: Frame;
  /** Shows a short status line in the frame. */
  status: (msg: string) => void;
}

export interface ProAction {
  label: string;
  title: string;
  run: () => void | Promise<unknown>;
}

/** The app's toast, as the Audio tab's sections get it. */
export type ProToast = (tone: "ok" | "err" | "warn" | "info", title: string, body?: string) => void;

/** Props of an extra Audio tab section: `live` is true while the tab is on screen. */
export interface AudioSectionProps {
  live: boolean;
  onToast: ProToast;
}

/** Props of an extra tab of Audio > Devices (the guard's History and Snapshots, Lastshot Plus). */
export interface GuardTabProps {
  live: boolean;
  onToast: ProToast;
  /** The guard's view changed (a snapshot was restored): read it again. */
  onChanged: () => void;
}

export interface GuardTab {
  id: string;
  label: string;
  Panel: ComponentType<GuardTabProps>;
}

/** Props of Auto-duck's box in Audio > Devices > Default devices (Lastshot Plus). */
export interface AutoDuckProps {
  s: GuardSettings;
  onSave: (s: Partial<GuardSettings>, ok?: string) => Promise<void>;
}

/** Props of the Studio page (a Pro module): the app's settings, screens and recording bar. */
export interface StudioPageProps {
  settings: AppSettings;
  monitors: MonitorInfo[];
  bar: BarState | null;
  onToast: ProToast;
  onPatch: (p: Partial<AppSettings>) => void;
}

/** Files' opt-in whole-PC name index (Lastshot Plus): the calls the page makes. */
export interface PcIndexApi {
  search: (query: string, limit: number) => Promise<PcResult>;
  status: (start: boolean) => Promise<IndexStatus>;
  configure: (c: { on?: boolean; drives?: string[]; capMb?: number }) => Promise<IndexStatus>;
  rebuild: () => Promise<IndexStatus>;
  drives: () => Promise<IndexDrive[]>;
}

/** Props of an extra Home section (below the three actions). */
export interface HomeSectionProps {
  /** The engine's newest stats (the replay's state, picture size, frame rate). */
  stats: EngineStats;
  settings: AppSettings;
  /** Opens a Settings section by id. */
  onOpenSettings: (section: string) => void;
}

export interface ProModule {
  /** Extra sections on Home, below the three actions, in this order. Unset in the free build. */
  homeSections?: ComponentType<HomeSectionProps>[];
  /** The Studio page (a Pro module). Unset in the free build, which lists no Studio. */
  StudioPage?: ComponentType<StudioPageProps>;
  /** Extra tabs of Audio > Devices (Lastshot Plus: History, Snapshots). Empty in the free build. */
  guardTabs: GuardTab[];
  /** Auto-duck's box in Audio > Devices (Lastshot Plus). Unset in the free build. */
  autoDuck?: ComponentType<AutoDuckProps>;
  /** Restore a saved guard setup ("Back to how it was" in Audio > Devices; Lastshot Plus). Unset in the free build. */
  guardApi?: { preview: (id: string) => Promise<Change[]>; restore: (id: string) => Promise<Change[]> };
  /** The opt-in whole-PC name index (Lastshot Plus). Unset in the free build, which only searches live. */
  pcIndex?: PcIndexApi;
  /** Extra rows in a Settings section (Lastshot Plus: Files > the This PC index), by section. */
  settingsRows?: Partial<Record<"files", ComponentType[]>>;
  /** Draws the inside of a frame of a Pro kind ("board", "live"). */
  FrameBody: ComponentType<FrameBodyProps> | null;
  /** Extra buttons in Pinned pictures ("New reference board", …). */
  panelActions: ProAction[];
  /** The Pinned pictures's view buttons a Pro frame kind handles (by kind). */
  frameCommands?: Partial<Record<string, FrameCmd[]>>;
  /** Extra sections at the end of the Audio tab, in this order. */
  audioSections: ComponentType<AudioSectionProps>[];
  /**
   * Editor tracks per kind (video, overlay, audio). Unset: the free app's one
   * of each, plus the spare track that takes anything.
   */
  editorTracksPerKind?: number;
}
