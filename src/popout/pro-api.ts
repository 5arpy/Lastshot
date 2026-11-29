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
import type { Layer } from "../lib/studio";
import type { AppSettings, CaptureSource, EngineStats } from "../lib/types";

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

/**
 * Props of Studio's scenes strip (Lastshot Pro). Studio owns the layers and
 * the source; the strip saves them as scenes and switches between them.
 */
export interface StudioScenesProps {
  /** The layers Studio shows now. */
  layers: Layer[];
  /** What is being recorded now (unset = the whole screen). */
  captureSource: CaptureSource | null | undefined;
  /** A scene was switched on: show its layers (the engine already has them). */
  onLayers: (layers: Layer[]) => void;
  /** A scene with its own source was switched on: the source changed. */
  onSource: (source: CaptureSource) => void;
  onToast: ProToast;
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
  /**
   * Studio's scenes strip (Lastshot Pro). Unset in the free build, which
   * shows a one-line note instead.
   */
  StudioScenes?: ComponentType<StudioScenesProps>;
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
