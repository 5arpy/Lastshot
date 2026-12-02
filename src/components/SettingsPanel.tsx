import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import pro from "lastshot-pro";
import { SETTINGS_CATEGORIES } from "../lib/settingsCategories";
import UpdatesSection from "./UpdatesSection";
import { newsFor, useUpdates } from "../lib/updateStore";
import { CloseX } from "./Popup";
import ChoiceDialog from "./ChoiceDialog";
import { quitQuestion } from "../lib/replayAsk";
import { DEFAULT_SETTINGS, lastshot, type HotkeyStatus } from "../lib/bridge";
import { errSentence } from "../lib/errors";
import { keyHint } from "../lib/shortcuts";
import { APP_SCOPE } from "../lib/appKeys";
import type {
  AppSettings,
  AudioDevice,
  EngineStats,
  MonitorInfo,
  PowerState,
  SaveKey,
  SnipKeyAction,
  SnipKeys,
  UpdateProgress,
} from "../lib/types";
import { formatBytes } from "../lib/format";
import { isIntegratedAdapter } from "../lib/gpu";
import { cn } from "../utils/cn";
import { wordScore, rankRows, strongCut, type RankRow } from "../lib/settingsSearch";
import AboutSection from "./AboutSection";
import { Choice, Row, SearchBlock, Section, SettingsPage, SettingsReveal, SettingsDefaults, SettingsSearch, Toggle, rowText, searchWords, wordAt } from "./ui";
import { useShortcuts } from "../lib/useShortcuts";
import RangeField from "./RangeField";
import PresetOrCustom from "./PresetOrCustom";
import { AFTER_ACTS, AFTER_DEFAULT, AFTER_KEYS, afterChoice } from "../lib/snipAfter";
import { confirmAsk } from "../lib/confirm";
import { previewSnipName, DEFAULT_SNIP_NAME, SNIP_NAME_TOKENS } from "../lib/snipName";
import { retentionAllowed } from "../lib/retention";
import AppAudioPicker from "./AppAudioPicker";
import ClipSoundCard from "./ClipSoundCard";
import { percentDb } from "../lib/clipSound";
import { openWindowsPage } from "../lib/errorFixes";
import NotesSettings from "../notes/NotesSettings";
import ShortcutsSettings from "./ShortcutsSettings";
import { ACTIONS } from "../lib/actions";
import { CommandLineRows, HealthRows, LogViewer, SettingsFileRow, StartFreshRow, StartupRows, restoreDefaults } from "./AppTools";
import { acceleratorFromEvent } from "../lib/accelerator";
import { screenshotsDir, shownPath } from "../lib/pathDisplay";
import { getTheme, onThemeChange, setTheme, type ThemeChoice } from "../lib/theme";
import { OPTIONAL_OS_HOTKEYS, OS_HOTKEYS, osHotkeyClash, osResetPlan, type OsHotkeyAction } from "../lib/osHotkeys";
import { loadKeyTable, tableClash, type KeyEntry } from "../lib/keyTable";
import { CountdownRow, ScreenRecordingMore, VideoQualityRows } from "./RecordingSettings";
import { qualitySummary } from "../lib/recordOptions";
import ViewerRows from "./ViewerRows";
import SubtitleRows from "./SubtitleRows";
import EditorRows from "./EditorRows";
import { replayStatus } from "../lib/replayState";
import NumberField from "./NumberField";
import HistorySettingsRows from "./HistorySettingsRows";
import ShareLogRows from "./ShareLogRows";
import DiscordSection, { DISCORD_KEYS } from "./DiscordSection";
import { APP_SCOPE_ID, appScope } from "../lib/history/ops";
import { setFocusScope } from "../lib/history/scope";
import { describeStep, historyNotice, panel, useScopeVersion } from "../lib/history/panel";
import { useTabActive } from "../lib/tabActive";

interface Props {
  settings: AppSettings;
  /** Applies a patch and says whether it worked (import, reset). */
  onApply?: (p: Partial<AppSettings>) => Promise<boolean>;
  stats: EngineStats;
  monitors: MonitorInfo[];
  version: string;
  /** Live battery/RAM snapshot for the ECO telemetry row (null = not read yet). */
  power?: PowerState | null;
  onChange: (patch: Partial<AppSettings>) => void;
  onRestartEngine: () => void;
  onOpenFolder: () => void;
  onChooseFolder: () => void;
  /** Picks a folder to add to "Also show clips from". */
  onAddLibraryFolder: () => void;
  /** Folder picker; resolves to null when cancelled. */
  onPickFolder: (title: string) => Promise<string | null>;
  /** Opens a folder in Explorer. */
  onOpenPath: (path: string) => void;
  /** Old update props (the hub still passes the check one); updates live in UpdatesSection now. */
  updateProgress?: UpdateProgress | null;
  onCheckForUpdates?: () => void;
  /** The main window: updates can be downloaded and installed from here (elsewhere they are only shown). */
  updatesHere?: boolean;
  onOpenScreenshots: () => void;
  native: boolean;
  /** Game profiles editor, shown in the Clips & storage advanced area. */
  profiles?: ReactNode;
  /** Live encoder / pipeline details, shown in the Instant replay advanced area. */
  diagnostics?: ReactNode;
  /** The category on screen (`lastshot://settings/<category>`); a section id or unknown → its category or the first. */
  page?: string | null;
  /** One row to bring into view and flash (`#<row>` of the address). */
  row?: string | null;
  /** Goes to a category (a step in the tab's history). */
  onPage?: (category: string) => void;
}

const SMALL_BTN = "rounded border border-line bg-surface-2 px-3 py-1 text-[11px] font-medium text-ink hover:border-accent";

/** The most RAM the replay may take: a quarter of the PC's memory, or the typed limit (up to three quarters), never below 256 MB.
 *  The engine's own rule: media/ring_budget.rs `ceiling`. The engine also keeps free memory above a floor while it runs. */
export const bufferRamCap = (totalRamBytes: number, limitMb = 0) => {
  if (!totalRamBytes) return 1.5 * 2 ** 30;
  const c = limitMb > 0 ? Math.min(limitMb * 2 ** 20, (totalRamBytes * 3) / 4) : totalRamBytes / 4;
  return Math.max(c, 256 * 2 ** 20);
};

/** Choices for the replay's memory limit, in MB (0 = automatic). */
const RAM_LIMITS_GB = [1, 2, 4, 8];

/** How long a replay of `bytes` lasts at `bitrateKbps` (the engine's 1.6x head room). */
const secondsIn = (bytes: number, bitrateKbps: number) => bytes / (((bitrateKbps || 1) * 1000) / 8 * 1.6);

/** "about 12 min" (or "more than 60 min"): how long `bytes` of replay lasts at `bitrateKbps`. */
const fitsLabel = (bytes: number, bitrateKbps: number) => {
  const s = secondsIn(bytes, bitrateKbps);
  if (s >= 3600) return "more than 60 min";
  return `about ${lengthLabel(Math.max(5, Math.floor(s / 5) * 5))}`;
};

/** What "Reset this section" puts back (keys, folders and devices stay). */
const RESET_KEYS = {
  audio: ["gameVolume","micVolume","cleanVoice","captureMicrophone","captureSystemAudio"],
  snip: ["screenshotFormat","screenshotQuality","screenshotCopy","screenshotCopyPath","screenshotName","screenshotAfter","snipAfterArea","snipAfterLast","snipAfterWindow","snipWindowShadow","snipResize","snipSaveToFolder","hubOpens","snipKeepReady","snipPointer","snipDelaySecs"],
  recording: ["bufferSeconds","performanceMode","targetFps","replayRamLimitMb","replayStore","audioKbps","audioMono","adaptiveEco","ecoBatteryThresholdPct","ecoRamFreeGbs"],
  saveNotice: ["saveCard","saveCardCorner","saveCardSize","saveCardOpacity","saveCardSeconds","saveCardOff","saveCardNeverGames"],
  marks: ["marksPreroll","marksSaveClip","marksChime"],
  storage: ["organizeByGame","autosaveOnGameExit","privacyPauseWhenUnfocused","openTrimmerAfterSave","playSaveSound","autoCleanupDays","cleanupMaxGb"],
  appLook: ["alwaysOnTop","uiScale","streamerMode"],
  appStartup: ["launchAtStartup","startModules","minimizeToTray","keepWindowWarm"],
  appPerf: ["resourceGuard","resourceGuardMode","warmLoading","warmSkip","tabUnloadMinutes"],
  appNotify: ["notifyInfo","notifySound"],
  discord: DISCORD_KEYS,
};
const ALL_RESET_KEYS = Object.values(RESET_KEYS).flat();

export { SETTINGS_CATEGORIES };

/** Sections that live in another category than their own id. */
const SECTION_CATEGORY: Record<string, string> = { hotkeys: "shortcuts", "app-startup": "app", "app-performance": "app", "app-notifications": "app", "app-updates": "app", "app-about": "app", "app-maintenance": "app", notifications: "app", startup: "app", updates: "app", appearance: "app", health: "recording", sounds: "audio", captures: "snip" };
/** The category an address part names (a category, a section id), else the first. */
export function settingsCategory(part?: string | null): string {
  const id = (part ?? "").split("#")[0].split("/")[0].toLowerCase();
  const c = SECTION_CATEGORY[id] ?? id;
  return SETTINGS_CATEGORIES.some((x) => x.id === c) ? c : SETTINGS_CATEGORIES[0].id;
}

const BUFFER_PRESETS = [15, 30, 60, 120, 300, 600, 1200];
const FPS_PRESETS = [30, 60, 120, 144];
/** Discord: 10 MB free, 50 MB Nitro Basic, 500 MB Nitro (as of 2025). */
const SHARE_PRESETS = [8, 10, 25, 50, 100, 500];
const CLEANUP_PRESETS = [
  { days: 0, label: "Off (keep forever)" },
  { days: 7, label: "7 days" },
  { days: 14, label: "14 days" },
  { days: 30, label: "30 days" },
  { days: 60, label: "60 days" },
  { days: 90, label: "90 days" },
  { days: 180, label: "180 days" },
  { days: 365, label: "1 year" },
];

/** Click-to-record hotkey badge. */
function HotkeyRecorder({
  value,
  recording,
  onStart,
  optional,
}: {
  value: string;
  recording: boolean;
  onStart: () => void;
  /** Off until set; Backspace clears it again. */
  optional?: boolean;
}) {
  const ref = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (!recording) return;
    ref.current?.focus();
  }, [recording]);
  return (
    <button
      ref={ref}
      type="button"
      onClick={onStart}
      disabled={recording}
      data-needs-keys=""
      title={optional ? "Click, then press the new shortcut (Backspace: none)" : "Click, then press the new shortcut"}
      className={cn(
        "relative rounded border px-3 py-1 font-mono text-[11px] font-semibold tracking-wide transition-colors",
        recording
          ? "border-accent bg-accent/20 text-accent-fg"
          : "border-line-3 bg-surface text-ink hover:border-accent/60 hover:bg-surface-2",
      )}
    >
      {recording ? (
        <>
          <span className="mr-1.5 inline-block h-1.5 w-1.5 animate-rec rounded-full bg-accent align-middle" />
          Press keys…
        </>
      ) : value ? (
        value.toUpperCase()
      ) : (
        <span className="font-sans font-normal text-ink-3">None</span>
      )}
    </button>
  );
}

/**
 * The extra screenshot shortcuts (none by default; one click takes the
 * suggested keys). They work from any app, like the capture hub's key.
 * Names come from the action registry (`lib/actions.ts`).
 */
const SNIP_KEY_ROWS: { action: SnipKeyAction; label: string; hint: string; suggest: string }[] = (
  [
    ["draw", "Alt+Shift+D"],
    ["text", "Alt+Shift+T"],
    ["colour", "Alt+Shift+I"],
    ["last", "Alt+Shift+L"],
    ["window", "Alt+Shift+W"],
    ["rec", "Alt+Shift+A"],
    ["live", "Alt+Shift+P"],
    ["bars", "Ctrl+Alt+B"],
    ["delay", "Alt+Shift+5"],
  ] as const
)
  .map(([action, suggest]) => ({ action, label: ACTIONS[action].label, hint: ACTIONS[action].about, suggest }));
/** An older second key for the hub: listed only while it is set, so it can be cleared. */
const HUB_KEY_ROW = { action: "hub" as const, label: `${ACTIONS.hub.label} (a second shortcut)`, hint: ACTIONS.hub.about, suggest: "Alt+Shift+H" };

/** The kinds of save that get a card, each with its own switch (stored as the list of kinds turned off). */
const CARD_KINDS = [
  { id: "clip", label: "Clips" },
  { id: "recording", label: "Recordings" },
  { id: "screenshot", label: "Screenshots" },
  { id: "mark", label: "Marks" },
] as const;

function CardKinds({ off, onChange }: { off: string[]; onChange: (off: string[]) => void }) {
  return (
    <div className="flex flex-wrap justify-end gap-x-4 gap-y-2" data-testid="save-card-kinds">
      {CARD_KINDS.map((k) => {
        const on = !off.includes(k.id);
        return (
          <label key={k.id} className="flex items-center gap-2 text-[12px] text-ink-2">
            <Toggle on={on} label={`A card for ${k.label.toLowerCase()}`} onClick={() => onChange(on ? [...off, k.id] : off.filter((x) => x !== k.id))} />
            {k.label}
          </label>
        );
      })}
    </div>
  );
}

/** "Never show over these games": the games as chips with an x, a box to type one (Enter adds), and the game folders as suggestions. */
function NeverGames({ value, onChange }: { value: string[]; onChange: (v: string[]) => void }) {
  const [text, setText] = useState("");
  const [known, setKnown] = useState<string[]>([]);
  useEffect(() => {
    let alive = true;
    void lastshot
      .noticeGames()
      .then((g) => alive && setKnown(g))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);
  const add = (raw: string) => {
    const g = raw.trim();
    if (!g) return;
    if (!value.some((v) => v.toLowerCase() === g.toLowerCase())) onChange([...value, g]);
    setText("");
  };
  return (
    <div className="flex max-w-[360px] flex-col items-end gap-1.5">
      {value.length > 0 && (
        <div className="flex flex-wrap justify-end gap-1" data-testid="never-games">
          {value.map((g) => (
            <span key={g} className="flex items-center gap-1 rounded-full border border-line bg-surface-2 py-0.5 pl-2 pr-1 text-[11px] text-ink-2">
              {g}
              <CloseX onClick={() => onChange(value.filter((v) => v !== g))} className="h-4 w-4" label={`Show the card over ${g} again`} />
            </span>
          ))}
        </div>
      )}
      <input
        list="never-games-known"
        value={text}
        placeholder="Add a game"
        aria-label="Add a game the card never shows over"
        data-testid="never-games-input"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.preventDefault(), add(text));
          else if (e.key === "Escape" && text) (e.stopPropagation(), setText(""));
        }}
        onBlur={() => add(text)}
        className="w-48 rounded border border-line bg-surface-2 px-2 py-1 text-[12px] text-ink focus:border-accent focus:outline-none"
      />
      <datalist id="never-games-known">
        {known.filter((k) => !value.some((v) => v.toLowerCase() === k.toLowerCase())).map((k) => (
          <option key={k} value={k} />
        ))}
      </datalist>
    </div>
  );
}

function SnipKeyRows({
  keys,
  recording,
  onRecord,
  onSet,
  status,
  onRetry,
  error,
}: {
  keys: SnipKeys | undefined;
  recording: string | null;
  onRecord: (a: SnipKeyAction) => void;
  onSet: (a: SnipKeyAction, accel: string) => void;
  status: HotkeyStatus | null;
  onRetry: () => void;
  error: string | null;
}) {
  const [open, setOpen] = useState(() => !!keys && Object.values(keys).some(Boolean));
  const rows = keys?.hub ? [...SNIP_KEY_ROWS, HUB_KEY_ROW] : SNIP_KEY_ROWS;
  const set = rows.filter((r) => keys?.[r.action]).length;
  return (
    <>
      <Row label="More shortcuts" hint={`Text, colour, Draw on screen, the last area or the window in front, straight from any app.`}>
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          className="rounded border border-line bg-surface-2 px-2.5 py-1 text-[11px] text-ink-2 hover:text-ink"
          data-testid="snip-keys-toggle"
        >
          {open ? "Hide" : set ? `${set} set · show` : "Show"}
        </button>
      </Row>
      {open &&
        rows.map((r) => (
          <SnipKeyRow key={r.action} row={r} value={keys?.[r.action] ?? ""} recording={recording === `snip-${r.action}`} onRecord={() => onRecord(r.action)} onSet={onSet} status={status} onRetry={onRetry} />
        ))}
      {open && error && <div className="px-1 pb-1 text-[11px] text-danger">{error}</div>}
    </>
  );
}

/** One screenshot key: the keys, "Not set" with the suggestion, and clear. */
function SnipKeyRow({
  row: r,
  value: v,
  recording: rec,
  onRecord,
  onSet,
  status,
  onRetry,
}: {
  row: { action: SnipKeyAction; label: string; hint: string; suggest: string };
  value: string;
  recording: boolean;
  onRecord: () => void;
  onSet: (a: SnipKeyAction, accel: string) => void;
  status?: HotkeyStatus | null;
  onRetry?: () => void;
}) {
  return (
    <Row label={r.label} hint={r.hint}>
      <div className="flex flex-wrap items-center justify-end gap-1.5" data-testid={`snip-key-${r.action}`}>
        {v || rec ? (
          <HotkeyRecorder value={v} recording={rec} onStart={onRecord} />
        ) : (
          <button
            type="button"
            onClick={onRecord}
            data-needs-keys=""
            title="Click, then press the new shortcut"
            className="rounded border border-dashed border-line-3 px-3 py-1 text-[11px] text-ink-3 hover:border-accent/60 hover:text-ink"
          >
            Not set
          </button>
        )}
        {!v && !rec && (
          <button
            type="button"
            onClick={() => onSet(r.action, r.suggest)}
            title={`Use ${r.suggest}`}
            className="rounded border border-line bg-surface-2 px-2 py-1 font-mono text-[10.5px] text-ink-2 hover:text-ink"
          >
            Use {r.suggest}
          </button>
        )}
        {v && (
          <button type="button" onClick={() => onSet(r.action, "")} title="Remove this shortcut" className="rounded px-1.5 py-1 text-[11px] text-ink-3 hover:text-ink">
            ✕
          </button>
        )}
        <HotkeyBadge status={status ?? null} action={`snip-${r.action}`} onRetry={onRetry ?? (() => undefined)} />
      </div>
    </Row>
  );
}

const SAVE_LENGTHS = [
  { value: 15, label: "15 s" },
  { value: 30, label: "30 s" },
  { value: 60, label: "1 min" },
  { value: 120, label: "2 min" },
  { value: 0, label: "Whole replay" },
];
const SAVE_SUGGEST = ["Alt+Shift+C", "Alt+Shift+V"];
const SAVE_SUGGEST_LENGTH = [30, 120];

/**
 * Two more replay save keys, each with its own length (30 s, 2 min, the
 * whole replay...). One key stays the default; these sit one click away.
 * The saved card says which length was saved. A key can also keep
 * recording for a few seconds after the press ("and the next 10 s").
 */
function SaveKeyRows({
  keys,
  bufferSeconds,
  recording,
  onRecord,
  onSet,
  status,
  onRetry,
  error,
}: {
  keys: SaveKey[] | undefined;
  bufferSeconds: number;
  recording: string | null;
  onRecord: (i: number) => void;
  onSet: (i: number, key: string, seconds: number, after: number) => void;
  status: HotkeyStatus | null;
  onRetry: () => void;
  error: string | null;
}) {
  const [open, setOpen] = useState(() => !!keys?.some((k) => k.key));
  const at = (i: number): SaveKey => {
    const k = keys?.[i];
    return k && (k.key || k.seconds || k.after) ? k : { key: "", seconds: SAVE_SUGGEST_LENGTH[i], after: 0 };
  };
  const set = [0, 1].filter((i) => at(i).key).length;
  return (
    <>
      <Row label="Save other lengths" hint="Save only the last 30 s, 2 min or the whole replay, each on its own key. Each clip says which length it saved.">
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          className="rounded border border-line bg-surface-2 px-2.5 py-1 text-[11px] text-ink-2 hover:text-ink"
          data-testid="save-keys-toggle"
        >
          {open ? "Hide" : set ? `${set} set · show` : "Show"}
        </button>
      </Row>
      {open &&
        [0, 1].map((i) => {
          const k = at(i);
          const rec = recording === `save-${i}`;
          const longer = k.seconds > bufferSeconds;
          return (
            <Row
              key={i}
              label={i === 0 ? "Save replay: second shortcut" : "Save replay: third shortcut"}
              hint={
                k.key
                  ? `Saves ${length(k.seconds, k.after)}.${longer ? ` The replay holds only ${lengthLabel(bufferSeconds)}, so that is all it can save.` : ""}`
                  : "Not set. Choose the shortcut, then the length."
              }
            >
              <div className="flex flex-col items-end gap-1.5" data-testid={`save-key-${i + 1}`}>
                <div className="flex flex-wrap items-center justify-end gap-1.5">
                  {k.key || rec ? (
                    <HotkeyRecorder value={k.key} recording={rec} onStart={() => onRecord(i)} />
                  ) : (
                    <button
                      type="button"
                      onClick={() => onRecord(i)}
                      data-needs-keys=""
                      title="Click, then press the new shortcut"
                      className="rounded border border-dashed border-line-3 px-3 py-1 text-[11px] text-ink-3 hover:border-accent/60 hover:text-ink"
                    >
                      Not set
                    </button>
                  )}
                  {!k.key && !rec && (
                    <button
                      type="button"
                      onClick={() => onSet(i, SAVE_SUGGEST[i], k.seconds, k.after)}
                      className="rounded border border-line bg-surface-2 px-2 py-1 font-mono text-[10.5px] text-ink-2 hover:text-ink"
                    >
                      Use {SAVE_SUGGEST[i]}
                    </button>
                  )}
                  {k.key && (
                    <button type="button" onClick={() => onSet(i, "", k.seconds, k.after)} title="Remove this shortcut" className="rounded px-1.5 py-1 text-[11px] text-ink-3 hover:text-ink">
                      ✕
                    </button>
                  )}
                  <HotkeyBadge status={status} action={`save-${i + 1}`} onRetry={onRetry} />
                </div>
                <Choice options={SAVE_LENGTHS} value={SAVE_LENGTHS.some((o) => o.value === k.seconds) ? k.seconds : -1} onPick={(v) => onSet(i, k.key, v, k.after)} />
                <div className="flex items-center gap-2 text-[11px] text-ink-3">
                  <SecondsField label="Length" value={k.seconds} max={MAX_BUFFER_SECONDS} onCommit={(v) => onSet(i, k.key, v, k.after)} />
                  <SecondsField label="then keep the next" value={k.after} max={120} onCommit={(v) => onSet(i, k.key, k.seconds, v)} />
                </div>
              </div>
            </Row>
          );
        })}
      {open && error && <div className="px-1 pb-1 text-[11px] text-danger">{error}</div>}
    </>
  );
}

/** The modifiers the hub's own keys use: the hub key's ("Ctrl+Alt" for
 * Ctrl+Alt+S), or Ctrl+Alt when it has none worth the name (the same rule
 * as the app's `bar_mods`). */
function hubKeyMods(hubKey: string | undefined): string {
  const parts = (hubKey ?? "").split("+").map((p) => p.trim()).filter(Boolean);
  const mods = parts.slice(0, -1);
  const real = mods.some((m) => ["ctrl", "control", "alt", "win", "super", "meta"].includes(m.toLowerCase()));
  return real ? mods.join("+") : "Ctrl+Alt";
}

function length(seconds: number, after: number): string {
  const head = seconds === 0 ? "the whole replay" : `the last ${lengthLabel(seconds)}`;
  return after > 0 ? `${head} and the next ${lengthLabel(after)}` : head;
}

/** A typed number of seconds ("0" = off / the whole replay), committed on blur or Enter. */
function SecondsField({ label, value, max, onCommit }: { label: string; value: number; max: number; onCommit: (v: number) => void }) {
  return (
    <label className="flex items-center gap-1">
      {label}
      <NumberField
        value={value}
        min={0}
        max={max}
        step={1}
        digits={0}
        unit=" s"
        onChange={(n) => onCommit(Math.round(n))}
        aria-label={`${label} in seconds (0 = ${label === "Length" ? "the whole replay" : "off"})`}
        className="w-14 rounded border border-line bg-app px-1.5 py-0.5 text-right text-[11px] text-ink outline-none focus:border-accent"
      />
      s
    </label>
  );
}

/**
 * Print Screen as the snip key, in one click. Windows may also open its own
 * Snipping Tool on the key ("Use the Print screen key to open screen
 * capture"): the row says so and opens Windows' own page for that option.
 * Lastshot never changes the Windows option itself.
 */
function PrintScreenRow({
  areaKey,
  onSet,
  status,
}: {
  areaKey: string;
  onSet: (a: SnipKeyAction, accel: string) => void;
  status: HotkeyStatus | null;
}) {
  const [windowsTakes, setWindowsTakes] = useState<boolean | null>(null);
  useEffect(() => {
    void lastshot.printScreenState().then((s) => setWindowsTakes(s.windowsTakesIt)).catch(() => setWindowsTakes(null));
  }, []);
  const on = areaKey.toLowerCase() === "printscreen";
  const notOurs = on && status?.keys.some((k) => (k.action as string) === "snip-area" && !k.ok);
  return (
    <Row
      label="Use the Print Screen key for screenshots"
      hint={on ? "Print Screen opens the screenshot straight away." : "One click, and Print Screen takes a screenshot, like the habit from Windows."}
    >
      <div className="flex flex-col items-end gap-1.5" data-testid="prtsc-row">
        <button
          type="button"
          onClick={() => onSet("area", on ? "Alt+Shift+S" : "PrintScreen")}
          className="rounded border border-line bg-surface-2 px-2.5 py-1 text-[11px] text-ink-2 hover:text-ink"
          data-testid="prtsc-toggle"
        >
          {on ? "Back to Alt+Shift+S" : "Use Print Screen"}
        </button>
        {(windowsTakes || notOurs) && (
          <span className="flex max-w-[300px] flex-col items-end gap-1 text-right text-[11px] text-ink-3" data-testid="prtsc-windows">
            <span>
              {notOurs
                ? "Windows keeps the Print Screen key for itself, so Lastshot cannot take it. Use Alt+Shift+S, or free the key as below. "
                : "Windows also opens its own Snipping Tool on Print Screen. "}
              To use only Lastshot, turn off “Use the Print screen key to open screen capture” in Windows. Lastshot does not change that for you.
            </span>
            <button
              type="button"
              onClick={() => void lastshot.openWindowsPrintScreenSettings().catch(() => undefined)}
              className="rounded border border-line bg-surface-2 px-2 py-0.5 text-[11px] text-ink-2 hover:text-ink"
            >
              Open the Windows keyboard settings
            </button>
          </span>
        )}
      </div>
    </Row>
  );
}

/** Red badge with "Try again" when a shortcut is not ours. */
function HotkeyBadge({ status, action, onRetry }: { status: HotkeyStatus | null; action: string; onRetry: () => void }) {
  const k = status?.keys.find((x) => x.action === action);
  if (!k || k.ok) return null;
  return (
    <span className="flex items-center gap-1.5" data-testid={`hotkey-bad-${action}`}>
      <span
        className="rounded-full bg-danger/15 px-2 py-0.5 text-[10px] font-semibold text-danger"
        title={`${k.accel} is being used by another app, so it does nothing in Lastshot. Pick other keys, or close that app and try again.`}
      >
        Not working
      </span>
      <button type="button" onClick={onRetry} className="rounded border border-line bg-surface-2 px-2 py-0.5 text-[10px] text-ink-2 hover:text-ink">
        Try again
      </button>
    </span>
  );
}

/** Longest instant replay, in seconds (60 min). Matches the backend clamp. */
const MAX_BUFFER_SECONDS = 3600;

/** Memory the engine keeps free while the replay runs: an eighth of the RAM, 1 to 3 GB (ring_budget.rs `free_floor`). */
const freeFloor = (totalRamBytes: number) => Math.min(3 * 2 ** 30, Math.max(2 ** 30, totalRamBytes / 8));

/** The replay's memory limit: Auto, a few presets, or any number of GB typed in. */
function RamLimitInput({ value, totalRamBytes, onCommit }: { value: number; totalRamBytes: number; onCommit: (mb: number) => void }) {
  const maxGb = totalRamBytes ? Math.max(1, Math.floor((totalRamBytes * 3) / 4 / 2 ** 30)) : 64;
  const presets = RAM_LIMITS_GB.filter((g) => g <= maxGb).map((g) => ({ value: g * 1024, label: `${g} GB` }));
  return (
    <div className="flex flex-col items-end gap-2">
      <Choice
        options={[{ value: 0, label: "Auto", title: "A quarter of your RAM" }, ...presets]}
        value={[0, ...presets.map((p) => p.value)].includes(value) ? value : -1}
        onPick={onCommit}
      />
      <label className="flex items-center gap-1.5 text-[12px] text-ink-3">
        or
        <NumberField
          value={value / 1024}
          min={0}
          max={maxGb}
          step={0.5}
          digits={2}
          offAtMin
          emptyValue={0}
          placeholder="Auto"
          unit=" GB"
          onChange={(gb) => onCommit(gb <= 0 ? 0 : Math.round(Math.max(0.25, gb) * 1024))}
          aria-label="Replay memory limit in GB"
          className="w-20 rounded border border-line bg-app px-2 py-1 text-right font-mono text-[12px] text-ink outline-none focus:border-accent"
        />
        GB
      </label>
    </div>
  );
}

function lengthLabel(s: number): string {
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  const r = s % 60;
  return r ? `${m} min ${r} s` : `${m} min`;
}

/** Replay length: presets plus any number of seconds typed in. */
function BufferLengthInput({ value, onCommit }: { value: number; onCommit: (s: number) => void }) {
  return (
    <div className="flex flex-col items-end gap-2">
      <Choice
        options={BUFFER_PRESETS.map((s) => ({ value: s, label: s >= 60 ? `${s / 60} min` : `${s} s` }))}
        value={value}
        onPick={onCommit}
      />
      <label className="flex items-center gap-1.5 text-[12px] text-ink-3">
        or
        <NumberField
          value={value}
          min={5}
          max={MAX_BUFFER_SECONDS}
          step={5}
          digits={0}
          unit=" s"
          onChange={(n) => onCommit(Math.round(n))}
          aria-label="Length in seconds"
          className="w-20 rounded border border-line bg-app px-2 py-1 text-right font-mono text-[12px] text-ink outline-none focus:border-accent"
        />
        seconds
      </label>
    </div>
  );
}

/** Size limit input: free number plus quick presets. */
function ShareSizeInput({ value, onCommit }: { value: number; onCommit: (mb: number) => void }) {
  return (
    <div className="flex flex-col items-end gap-2">
      <label className="flex items-center gap-1.5 text-[12px] text-ink-3">
        <NumberField
          value={value}
          min={1}
          max={2000}
          step={1}
          digits={1}
          unit=" MB"
          defaultValue={DEFAULT_SETTINGS.shareSizeMb}
          onChange={(n) => onCommit(Math.round(n * 10) / 10)}
          aria-label="Share size limit in MB"
          className="w-20 rounded border border-line bg-app px-2 py-1 text-right font-mono text-[12px] text-ink outline-none focus:border-accent"
        />
        MB
      </label>
      <div className="flex flex-wrap justify-end gap-1">
        {SHARE_PRESETS.map((mb) => (
          <button
            key={mb}
            type="button"
            onClick={() => onCommit(mb)}
            className={cn(
              "rounded border px-2 py-0.5 font-mono text-[10px] transition-colors",
              value === mb
                ? "border-accent bg-accent text-white"
                : "border-line bg-surface-2 text-ink-3 hover:text-ink",
            )}
          >
            {mb}
          </button>
        ))}
      </div>
    </div>
  );
}

/** A folder setting: shows where, with Open / Change / Default. */
function FolderRow({
  label,
  hint,
  path,
  isDefault,
  onOpen,
  onChange,
  onReset,
}: {
  label: string;
  hint?: string;
  path: string;
  isDefault: boolean;
  onOpen: () => void;
  onChange: () => void;
  onReset: () => void;
}) {
  const btn =
    "rounded border border-line bg-surface-2 px-3 py-1 text-[11px] font-medium text-ink hover:border-accent";
  return (
    <Row
      label={label}
      hint={
        <>
          <span className="block truncate font-mono" title={shownPath(path)}>
            {shownPath(path)}
          </span>
          {hint && <span className="block">{hint}</span>}
        </>
      }
    >
      <div className="flex gap-2">
        <button type="button" onClick={onOpen} className={btn}>
          Open
        </button>
        <button type="button" onClick={onChange} className={btn}>
          Change
        </button>
        {!isDefault && (
          <button type="button" onClick={onReset} className={btn} title="Back to the default folder">
            Default
          </button>
        )}
      </div>
    </Row>
  );
}

const textOf = (el: Element | null): string => (el ? rowText(el) : "");

/** The results view: scores every row that is on screen, puts the best first
 *  (CSS order; the rows stay the real, working controls), collapses weak ones. */
function rankOnScreen(root: HTMLElement, words: string[], showWeak: boolean, active: number, setStrong: (f: (p: string[]) => string[]) => void, setWeak: (f: (p: number) => number) => void) {
  const all = [...root.querySelectorAll<HTMLElement>("[data-setting-row]")];
  if (!words.length) {
    all.forEach((r) => {
      r.removeAttribute("data-active");
      r.removeAttribute("data-nohit");
      r.removeAttribute("data-weak");
      r.style.order = "";
    });
    setStrong((p) => (p.length ? [] : p));
    setWeak((p) => (p ? 0 : p));
    return;
  }
  const rows = all.filter((r) => !r.closest(".hidden"));
  const ranks: RankRow[] = rows.map((r) => {
    const lab = r.querySelector("[data-row-label]");
    // Custom rows (file name, free space) have no Row parts: their first text is the label.
    if (!lab) {
      const sec = r.closest<HTMLElement>("[data-settings-section]");
      const walk = document.createTreeWalker(r, NodeFilter.SHOW_TEXT, { acceptNode: (n) => (n.textContent?.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP) });
      const label = walk.nextNode()?.textContent?.trim() ?? "";
      return { label, hint: "", extra: rowText(r), section: textOf(sec?.querySelector(":scope > div:first-child") ?? null), category: sec?.dataset.settingsCategory ?? "", title: sec?.dataset.sectionTitle ?? "" };
    }
    return {
      label: lab.textContent ?? "",
      hint: r.querySelector("[data-row-hint]")?.textContent ?? "",
      extra: `${textOf(r.querySelector("[data-row-control]"))} ${textOf(r.querySelector("[data-row-below]"))}`,
      section: r.dataset.sec ?? "",
      category: r.dataset.cat ?? "",
      title: r.closest<HTMLElement>("[data-settings-section]")?.dataset.sectionTitle ?? "",
    };
  });
  const scores = rankRows(ranks, words);
  const cut = strongCut(scores);
  const order = rows.map((_, i) => i).filter((i) => scores[i] > 0).sort((a, b) => scores[b] - scores[a]);
  const strong: string[] = [];
  let weak = 0;
  all.forEach((r) => r.removeAttribute("data-active"));
  order.forEach((i, rank) => {
    const r = rows[i];
    const isWeak = scores[i] < cut;
    r.removeAttribute("data-nohit");
    if (isWeak) {
      r.setAttribute("data-weak", "");
      weak++;
    } else {
      r.removeAttribute("data-weak");
      strong.push(r.dataset.row ?? "");
    }
    r.style.order = String((isWeak ? 5000 : 10) + rank);
  });
  rows.forEach((r, i) => {
    if (scores[i] <= 0) r.setAttribute("data-nohit", "");
  });
  const list = [...root.querySelectorAll<HTMLElement>("[data-setting-row]:not([data-nohit])")].filter((r) => !r.closest(".hidden") && (showWeak || !r.hasAttribute("data-weak"))).sort((a, b) => Number(a.style.order) - Number(b.style.order));
  list[Math.min(active, list.length - 1)]?.setAttribute("data-active", "");
  setStrong((p) => (p.join("|") === strong.join("|") ? p : strong));
  setWeak((p) => (p === weak ? p : weak));
}

/** Highlights the search words in the visible settings (CSS highlights, no DOM changes). */
function markWords(root: HTMLElement | null, words: string[]) {
  const reg = (globalThis as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights;
  const H = (globalThis as { Highlight?: new (...r: Range[]) => unknown }).Highlight;
  if (!reg || !H) return;
  if (!root || !words.length) {
    reg.delete("settings-hit");
    return;
  }
  const ranges: Range[] = [];
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walk.nextNode(); n && ranges.length < 400; n = walk.nextNode()) {
    const el = n.parentElement;
    if (!el || el.closest(".hidden, input, textarea, select, svg, [role=dialog]")) continue;
    const t = (n.textContent ?? "").toLowerCase();
    for (const w of words) {
      for (let i = wordAt(t, w); i >= 0; i = wordAt(t, w, i + w.length)) {
        const r = document.createRange();
        r.setStart(n, i);
        r.setEnd(n, i + w.length);
        ranges.push(r);
      }
    }
  }
  reg.set("settings-hit", new H(...ranges));
}

/** The rows a person can walk with Up/Down, best first. */
function resultRows(root: HTMLElement | null, showWeak: boolean): HTMLElement[] {
  if (!root) return [];
  return [...root.querySelectorAll<HTMLElement>("[data-setting-row]:not([data-nohit])")]
    .filter((r) => !r.closest(".hidden") && (showWeak || !r.hasAttribute("data-weak")))
    .sort((a, b) => Number(a.style.order) - Number(b.style.order));
}

export default function SettingsPanel({
  settings,
  stats,
  monitors,
  version,
  power,
  onChange,
  onApply,
  onRestartEngine,
  onOpenFolder,
  onChooseFolder,
  onAddLibraryFolder,
  onPickFolder,
  onOpenPath,
  updatesHere = false,
  onOpenScreenshots,
  native,
  profiles,
  diagnostics,
  page: pageProp,
  row,
  onPage: onPageProp,
}: Props) {
  // Controlled by a tab (page + onPage), or on its own (the capture hub's Settings panel): a host that
  // passes no onPage still gets a working rail and "Change in Shortcuts" (they were silent no-ops there).
  const [ownPage, setOwnPage] = useState<string | null>(null);
  useEffect(() => setOwnPage(null), [pageProp]);
  const page = onPageProp ? pageProp : (ownPage ?? pageProp ?? null);
  // "recording#quality" (a link between pages without an address bar of their own): the part after # is the row.
  const rowAt = !onPageProp && ownPage?.includes("#") ? ownPage.split("#")[1] : null;
  const onPage = onPageProp ?? setOwnPage;
  const [logOpen, setLogOpen] = useState(false);
  // Bumped when the "Delete old clips" confirm is cancelled: the typed field starts over from the saved value.
  const [cleanupKey, setCleanupKey] = useState(0);
  // "Delete old clips": what the next start would move to the Recycle Bin.
  const [oldPreview, setOldPreview] = useState<{ days: number; count: number; bytes: number } | null>(null);
  useEffect(() => {
    const days = settings.autoCleanupDays;
    if (!(days > 0)) {
      setOldPreview(null);
      return;
    }
    let live = true;
    void lastshot
      .previewOldClips(days)
      .then((p) => live && setOldPreview({ days, ...p }))
      .catch(() => live && setOldPreview(null));
    return () => {
      live = false;
    };
  }, [settings.autoCleanupDays]);
  // Quit asks first while something would be lost.
  const quitSaving = useRef(false);
  const [quitAsk, setQuitAsk] = useState<{ body: string; canSave: boolean } | null>(null);
  const askQuit = async () => {
    let recording: number | null = null;
    try {
      const b = await lastshot.getBarState();
      recording = b.recording ? b.recording.seconds : null;
    } catch {
      /* ask by the replay alone */
    }
    const others = await lastshot.quitReasons();
    const r = replayStatus(stats);
    const q = quitQuestion(recording, r.can_save ? r.held_seconds : 0, others);
    if (!q) return void lastshot.quit();
    setQuitAsk(q);
  };
  // Removing a library folder can be undone for 30 s (only the list changes; the files stay).
  const [removedFolder, setRemovedFolder] = useState<{ path: string; at: number } | null>(null);
  useEffect(() => {
    if (!removedFolder) return;
    const t = setTimeout(() => setRemovedFolder(null), 30_000);
    return () => clearTimeout(t);
  }, [removedFolder]);
  const category = settingsCategory(page);
  // ---------------------------------------------------------------- search
  const [query, setQuery] = useState("");
  const words = useMemo(() => searchWords(query), [query]);
  const search = useMemo(() => ({ words, sectionHit: false }), [words]);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [noHits, setNoHits] = useState(false);
  const [closest, setClosest] = useState<string[]>([]);
  /** The results view: the strong rows in order, how many are loosely related, and whether those show. */
  const [strongIds, setStrongIds] = useState<string[]>([]);
  const [weakCount, setWeakCount] = useState(0);
  const [showWeak, setShowWeak] = useState(false);
  const [active, setActive] = useState(0);
  useEffect(() => {
    setShowWeak(false);
    setActive(0);
  }, [query]);
  // Settings changes are steps in the app history (Ctrl+Z here undoes the last one; the history tree lists them all).
  const appHist = appScope();
  useScopeVersion(appHist);
  const tabOn = useTabActive();
  useEffect(() => {
    if (tabOn) setFocusScope(APP_SCOPE_ID);
  }, [tabOn]);
  const stepApp = (verb: "Undo" | "Redo") => {
    const label = verb === "Undo" ? appHist.tree.undoLabel : appHist.tree.redoLabel;
    void (verb === "Undo" ? appHist.undo() : appHist.redo()).then((r) => {
      const d = describeStep(verb, r, verb === "Undo" ? "Nothing to undo" : "Nothing to redo");
      historyNotice(r.moved > 0 && !r.skipped?.length ? `${verb === "Undo" ? "Undone" : "Redone"}: ${label ?? "change"}` : d.text, d.tone);
    });
  };
  useShortcuts("settings", [
    { keys: "Ctrl+Z", label: "Undo a settings change", group: "Settings", run: () => stepApp("Undo"), when: () => appHist.canUndo },
    { keys: "Ctrl+Y | Ctrl+Shift+Z", label: "Redo a settings change", group: "Settings", run: () => stepApp("Redo"), when: () => appHist.canRedo },
    {
      keys: "Ctrl+F",
      label: "Search settings",
      group: "Settings",
      run: () => {
        searchRef.current?.focus();
        searchRef.current?.select();
      },
    },
  ]);
  const searchKey = keyHint("settings", "Search settings") || "Ctrl+F";
  const helpKey = keyHint(APP_SCOPE, "cheat-sheet");
  const sizeKeys = ["ui-bigger", "ui-smaller", "ui-reset"].map((k) => keyHint(APP_SCOPE, k)).filter(Boolean);
  // After the sections had their say: is anything left, and mark the words.
  useEffect(() => {
    const raf = requestAnimationFrame(() => {
      const root = panelRef.current;
      if (!root) return;
      const none = words.length > 0 && !root.querySelector("[data-settings-section]:not(.hidden)");
      setNoHits(none);
      if (none) {
        // The rows that match at least one word (hidden rows stay in the page).
        const rows = [...root.querySelectorAll<HTMLElement>("[data-setting-row][data-row]")].map((r) => ({ label: r.querySelector("div div")?.textContent ?? "", text: rowText(r) }));
        const ranked = rows
          .map((r) => ({ label: r.label, s: words.reduce((a, w) => a + wordScore(r.text.toLowerCase(), w), 0) }))
          .filter((r) => r.label && r.s > 0)
          .sort((a, b) => b.s - a.s)
          .slice(0, 3)
          .map((r) => r.label);
        setClosest((c) => (c.join("|") === ranked.join("|") ? c : ranked));
      } else setClosest((c) => (c.length ? [] : c));
      rankOnScreen(root, words, showWeak, active, setStrongIds, setWeakCount);
      markWords(root, words);
    });
    return () => cancelAnimationFrame(raf);
  });
  useEffect(() => () => markWords(null, []), []);
  useEffect(() => {
    const root = panelRef.current;
    if (!root) return;
    const t = window.setTimeout(() => {
      const want = rowAt ?? row;
      const el = want ? root.querySelector<HTMLElement>(`[data-row="${CSS.escape(want)}"]`) : null;
      if (el) {
        el.scrollIntoView({ behavior: "smooth", block: "center" });
        el.classList.add("ring-2", "ring-accent/60", "rounded-lg");
        window.setTimeout(() => el.classList.remove("ring-2", "ring-accent/60", "rounded-lg"), 1800);
      } else root.parentElement?.closest(".overflow-y-auto")?.scrollTo({ top: 0 });
    }, 60);
    return () => window.clearTimeout(t);
  }, [category, row, rowAt]);
  /** Changed rows per category (read off the rows, which stay in the page while hidden). */
  const [changedBy, setChangedBy] = useState<Record<string, number>>({});
  useEffect(() => {
    const raf = requestAnimationFrame(() => {
      const root = panelRef.current;
      if (!root) return;
      const got: Record<string, number> = {};
      root.querySelectorAll<HTMLElement>("[data-setting-row][data-changed]").forEach((r) => {
        const c = r.closest<HTMLElement>("[data-settings-section]")?.dataset.settingsCategory;
        if (c) got[c] = (got[c] ?? 0) + 1;
      });
      setChangedBy((o) => (JSON.stringify(o) === JSON.stringify(got) ? o : got));
    });
    return () => cancelAnimationFrame(raf);
  });
  /** The blocks of the category on screen, for the in-page index (chips that jump to each). */
  const [index, setIndex] = useState<{ id: string; title: string }[]>([]);
  useEffect(() => {
    const raf = requestAnimationFrame(() => {
      const root = panelRef.current;
      if (!root) return;
      const got = [...root.querySelectorAll<HTMLElement>("[data-settings-section]")]
        .filter((x) => x.dataset.settingsCategory === category)
        .map((x) => ({ id: x.dataset.settingsSection ?? "", title: x.dataset.sectionTitle ?? "" }));
      setIndex((o) => (JSON.stringify(o) === JSON.stringify(got) ? o : got));
    });
    return () => cancelAnimationFrame(raf);
  });
  const jumpTo = (id: string) => {
    const el = panelRef.current?.querySelector<HTMLElement>(`#settings-${CSS.escape(id)}`);
    if (!el) return;
    el.scrollIntoView({ behavior: "smooth", block: "start" });
    el.classList.add("ring-2", "ring-accent/60");
    window.setTimeout(() => el.classList.remove("ring-2", "ring-accent/60"), 1400);
  };
  /** While searching: the categories that have hits. */
  const [hitCats, setHitCats] = useState<Set<string>>(new Set());
  useEffect(() => {
    if (!words.length) return;
    const raf = requestAnimationFrame(() => {
      const root = panelRef.current;
      if (!root) return;
      const got = new Set([...root.querySelectorAll<HTMLElement>("[data-settings-section]:not(.hidden)")].map((x) => x.dataset.settingsCategory ?? ""));
      setHitCats((h) => (h.size === got.size && [...got].every((x) => h.has(x)) ? h : got));
    });
    return () => cancelAnimationFrame(raf);
  });
  // A narrow window shows the categories as a row of chips: the one on screen comes into view.
  const navRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    navRef.current?.querySelector<HTMLElement>("[aria-current='page']")?.scrollIntoView({ inline: "center", block: "nearest" });
  }, [category]);
  const [recording, setRecording] = useState<OsHotkeyAction | `snip-${SnipKeyAction}` | `save-${number}` | null>(null);
  /** The backend's table of Windows-wide keys, so the clash checks here say what it will (read again after each change). */
  const [keyTable, setKeyTable] = useState<KeyEntry[]>([]);
  useEffect(() => {
    let alive = true;
    void loadKeyTable().then((t) => alive && setKeyTable(t));
    return () => {
      alive = false;
    };
  }, [settings]);
  /** Keys that could not be used (another Windows-wide hotkey has them). */
  const [hotkeyErr, setHotkeyErr] = useState<{ action: OsHotkeyAction; text: string } | null>(null);
  useEffect(() => {
    if (!hotkeyErr) return;
    const t = setTimeout(() => setHotkeyErr(null), 6000);
    return () => clearTimeout(t);
  }, [hotkeyErr]);
  const [snipKeyErr, setSnipKeyErr] = useState<string | null>(null);
  /** Apply restarts the recording engine: the replay buffer (the last seconds) is dropped, so it asks first. */
  // The monitor the running recording was started on (Settings shows Apply next to the row when it was changed).
  const monitorRan = useRef(settings.monitorIndex);
  const [, setMonRev] = useState(0);
  const applyWithAsk = async () => {
    const ok = await confirmAsk({
      title: "Restart instant replay?",
      body: "Applying this restarts instant replay. What it holds (the last seconds) starts empty, so anything not saved yet is lost. Use Save replay first if you need it.",
      confirmLabel: "Restart now",
    });
    if (ok) {
      monitorRan.current = settings.monitorIndex;
      setMonRev((n) => n + 1);
      onRestartEngine();
    }
  };
  const setSaveKey = (i: number, key: string, seconds: number, after: number) => {
    setSnipKeyErr(null);
    void lastshot.setSaveKey(i, key, seconds, after).catch((e) => setSnipKeyErr(errSentence(e)));
  };
  /** Why the hub key is Alt+S here, or that Ctrl+Alt+S stops a letter of the user's keyboard. */
  const [hubKeyNote, setHubKeyNote] = useState<string | null>(null);
  useEffect(() => {
    void lastshot.hubKeyNote(settings.hotkeySnip).then(setHubKeyNote).catch(() => setHubKeyNote(null));
  }, [settings.hotkeySnip]);
  const hubHint = hubKeyNote && ["alt+s", "ctrl+alt+s"].includes(settings.hotkeySnip.toLowerCase()) ? `${ACTIONS.hub.about} ${hubKeyNote}` : ACTIONS.hub.about;
  const setSnipKey = (action: SnipKeyAction, accel: string) => {
    setSnipKeyErr(null);
    void lastshot.setSnipHotkey(action, accel).catch((e) => setSnipKeyErr(errSentence(e)));
  };
  const [theme, setThemeState] = useState<ThemeChoice>(getTheme);
  useEffect(() => onThemeChange(setThemeState), []);
  const [hotkeyStatus, setHotkeyStatus] = useState<HotkeyStatus | null>(null);
  useEffect(() => {
    let off: (() => void) | undefined;
    let alive = true;
    void lastshot
      .getHotkeyStatus()
      .then((st) => alive && (setHotkeyStatus(st), setHotkeyCheckFailed(false)))
      .catch(() => alive && setHotkeyCheckFailed(true));
    void lastshot.onHotkeyStatus(setHotkeyStatus).then((u) => (alive ? (off = u) : u()));
    return () => {
      alive = false;
      off?.();
    };
  }, [settings.hotkeySave, settings.hotkeyToggle, settings.hotkeySnip, settings.hotkeyRecord, settings.hotkeyPause, settings.hotkeyMark, settings.hotkeyUnmark, settings.hotkeyRecMic, settings.hotkeyLastOpen, settings.hotkeyLastDelete, settings.hotkeyCardHide]);
  // Reading or re-trying the shortcuts failed: said here, or the red "Not working" badges would never show.
  const [hotkeyCheckFailed, setHotkeyCheckFailed] = useState(false);
  const retryHotkeys = () =>
    void lastshot
      .retryHotkeys()
      .then((st) => {
        setHotkeyStatus(st);
        setHotkeyCheckFailed(false);
      })
      .catch(() => setHotkeyCheckFailed(true));
  const [audioDevices, setAudioDevices] = useState<AudioDevice[]>([]);
  const [scanningDevices, setScanningDevices] = useState(false);

  // Engine value wins while recording; before a start we infer from the active
  // monitor's adapter so the light-recording copy is correct on an idle iGPU laptop.
  const integrated = useMemo(() => {
    if (stats.integrated_gpu) return true;
    const active =
      monitors.find((m) => m.index === settings.monitorIndex) ??
      monitors.find((m) => m.primary) ??
      monitors[0];
    return isIntegratedAdapter(active?.adapter);
  }, [stats.integrated_gpu, monitors, settings.monitorIndex]);

  const refreshAudioDevices = async () => {
    setScanningDevices(true);
    try {
      setAudioDevices(await lastshot.getAudioInputDevices());
    } catch {
      /* keep the last list */
    } finally {
      setScanningDevices(false);
    }
  };

  useEffect(() => {
    void refreshAudioDevices();
  }, []);

  useEffect(() => {
    if (!recording) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const accel = acceleratorFromEvent(e);
      if (accel === "__cancel__") {
        setRecording(null);
        return;
      }
      if (recording.startsWith("save-")) {
        if (!accel) return;
        const i = Number(recording.slice(5));
        const cur = settings.saveKeys?.[i];
        setSaveKey(i, accel, cur?.seconds ?? (i === 0 ? 30 : 120), cur?.after ?? 0);
        setRecording(null);
        return;
      }
      if (recording.startsWith("snip-")) {
        if (!accel) return;
        setSnipKey(recording.slice(5) as SnipKeyAction, accel);
        setRecording(null);
        return;
      }
      const action = recording as OsHotkeyAction;
      const hk = OS_HOTKEYS.find((o) => o.action === action)!;
      const bare = !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey;
      if (bare && (e.key === "Backspace" || e.key === "Delete") && OPTIONAL_OS_HOTKEYS.includes(action)) {
        // Optional keys can be taken off again.
        setRecording(null);
        setHotkeyErr(null);
        if (settings[hk.field]) onChange({ [hk.field]: "" } as Partial<AppSettings>);
        return;
      }
      if (!accel) return;
      setRecording(null);
      const clash = osHotkeyClash(settings, hk.field, accel)?.label ?? tableClash(keyTable, action, accel);
      if (clash) {
        setHotkeyErr({ action, text: `${accel} is already the shortcut for ${clash}. Pick other keys.` });
        return;
      }
      setHotkeyErr(null);
      if (settings[hk.field] !== accel) onChange({ [hk.field]: accel } as Partial<AppSettings>);
    };
    // Clicking elsewhere or leaving the window stops listening.
    const cancel = () => setRecording(null);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("mousedown", cancel);
    window.addEventListener("blur", cancel);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("mousedown", cancel);
      window.removeEventListener("blur", cancel);
    };
  }, [recording, onChange, settings, keyTable]);

  /** Puts Windows-wide keys back to their defaults; a default another key holds is refused with the reason. */
  const resetOsKeys = (actions: readonly OsHotkeyAction[]) => {
    const patch: Record<string, string> = {};
    for (const a of actions) {
      const f = OS_HOTKEYS.find((o) => o.action === a)!.field;
      const def = DEFAULT_SETTINGS[f];
      if (withDefaults[f] === def) continue;
      const clash = def ? osHotkeyClash({ ...settings, ...patch } as AppSettings, f, def) : null;
      if (clash) {
        setHotkeyErr({ action: a, text: `${def} is now the shortcut for ${clash.label}. Change that one first.` });
        continue;
      }
      patch[f] = def;
    }
    if (Object.keys(patch).length) onChange(patch as Partial<AppSettings>);
  };
  /** "Reset all keys": every Windows-wide key and the extra screenshot keys; the old ones wait for about 10 s (Undo). */
  const [keysUndo, setKeysUndo] = useState<{ os: Record<string, string>; snip: [SnipKeyAction, string][] } | null>(null);
  const [keysSure, setKeysSure] = useState(false);
  useEffect(() => {
    if (!keysUndo) return;
    const t = window.setTimeout(() => setKeysUndo(null), 10000);
    return () => window.clearTimeout(t);
  }, [keysUndo]);
  const resetAllKeys = async () => {
    setKeysSure(false);
    const snip = (Object.entries(settings.snipKeys ?? {}) as [SnipKeyAction, string][]).filter(([, v]) => !!v);
    // The screenshot keys go first, one call each: a failure is shown, and that key stays.
    const results = await Promise.allSettled(snip.map(([a]) => lastshot.setSnipHotkey(a, "")));
    const cleared = snip.filter((_, i) => results[i].status === "fulfilled");
    const stuck = snip.filter((_, i) => results[i].status === "rejected");
    // A default that a key we keep still holds (extra save keys, a screenshot key that would not clear) is not taken.
    const kept = [...(settings.saveKeys ?? []).map((k) => k.key), ...stuck.map(([, v]) => v)];
    const plan = osResetPlan(
      Object.fromEntries(OS_HOTKEYS.map((o) => [o.field, withDefaults[o.field]])),
      Object.fromEntries(OS_HOTKEYS.map((o) => [o.field, DEFAULT_SETTINGS[o.field]])),
      kept,
    );
    if (Object.keys(plan.patch).length) onChange(plan.patch as Partial<AppSettings>);
    const notes: string[] = [];
    if (stuck.length) notes.push(`${stuck.length} screenshot key${stuck.length === 1 ? " was" : "s were"} not reset: ${String((results[snip.indexOf(stuck[0])] as PromiseRejectedResult).reason)}`);
    for (const c of plan.clashed) {
      const label = OS_HOTKEYS.find((o) => o.field === c.field)?.label ?? c.field;
      notes.push(`${label} stays: ${c.accel} is used by another key of yours.`);
    }
    setSnipKeyErr(notes.length ? notes.join(" ") : null);
    setKeysUndo({ os: plan.old, snip: cleared });
  };
  const undoAllKeys = async () => {
    if (!keysUndo) return;
    if (Object.keys(keysUndo.os).length) onChange(keysUndo.os as Partial<AppSettings>);
    setKeysUndo(null);
    const results = await Promise.allSettled(keysUndo.snip.map(([a, v]) => lastshot.setSnipHotkey(a, v)));
    const bad = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    setSnipKeyErr(bad.length ? `Undo: ${bad.length} screenshot key${bad.length === 1 ? "" : "s"} could not be put back: ${String(bad[0].reason)}` : null);
  };
  // The recording options never see a missing field (a backend from before they existed).
  // Declared before keysChanged reads it (a later const crashed every Settings open, 2026-11-30).
  const withDefaults = useMemo(() => ({ ...DEFAULT_SETTINGS, ...settings }), [settings]);
  /** Shows the save card as it is set (with a value just picked), on this screen; Esc takes it away again. */
  const cardPreviewAt = useRef(0);
  const showCard = (over: { corner?: string; size?: string; opacity?: number }) => {
    cardPreviewAt.current = Date.now();
    void lastshot.previewSaveCard(over);
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || Date.now() - cardPreviewAt.current > 12_000) return;
      cardPreviewAt.current = 0;
      e.stopPropagation();
      void lastshot.hideSaveCard();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
  const keysChanged =
    OS_HOTKEYS.filter((o) => withDefaults[o.field] !== DEFAULT_SETTINGS[o.field]).length + Object.values(settings.snipKeys ?? {}).filter(Boolean).length;

  /** A Windows-wide hotkey: click to record, a red badge when another app has it. */
  /** A shortcut that lives in Shortcuts: its key here, and a way over to change it (declared once). */
  const hotkeyLink = (action: OsHotkeyAction) => {
    const field = OS_HOTKEYS.find((o) => o.action === action)!.field;
    return (
      <div className="flex items-center gap-2">
        <kbd className="rounded border border-line bg-surface-2 px-2 py-1 font-mono text-[11px] text-ink-2">{withDefaults[field] || "None"}</kbd>
        <button type="button" data-open="lastshot://settings/shortcuts" onClick={() => onPage("shortcuts")} className="rounded border border-line px-2 py-1 text-[11px] text-ink-3 hover:text-ink" title="The shortcuts are changed in one place: Settings › Shortcuts">
          Change in Shortcuts
        </button>
      </div>
    );
  };
  const hotkey = (action: OsHotkeyAction) => {
    const field = OS_HOTKEYS.find((o) => o.action === action)!.field;
    return (
      <div className="flex flex-col items-end gap-1">
        <div className="flex items-center gap-2">
          <HotkeyRecorder
            value={withDefaults[field]}
            optional={OPTIONAL_OS_HOTKEYS.includes(action)}
            recording={recording === action}
            onStart={() => {
              setHotkeyErr(null);
              setRecording(action);
            }}
          />
          <HotkeyBadge status={hotkeyStatus} action={action} onRetry={retryHotkeys} />
          {withDefaults[field] !== DEFAULT_SETTINGS[field] && (
            <button
              type="button"
              onClick={() => resetOsKeys([action])}
              title={`Back to the default key (${DEFAULT_SETTINGS[field] || "none"})`}
              aria-label={`Reset the key for ${OS_HOTKEYS.find((o) => o.action === action)!.label}`}
              data-testid="hotkey-reset"
              className="rounded px-1 text-[12px] text-accent hover:text-accent-fg"
            >
              ↺
            </button>
          )}
        </div>
        {hotkeyErr?.action === action && (
          <span role="alert" className="flex max-w-[280px] items-start gap-1 text-right text-[11px] text-danger">
            <span>{hotkeyErr.text}</span>
            <CloseX onClick={() => setHotkeyErr(null)} className="h-5 w-5 text-danger" />
          </span>
        )}
      </div>
    );
  };

  // "Changed" dots, row resets and "Reset this section" read the defaults.
  const defKey = (k: string) => k as keyof AppSettings;
  const isChanged = (k: string) => JSON.stringify((withDefaults as AppSettings)[defKey(k)]) !== JSON.stringify(DEFAULT_SETTINGS[defKey(k)]);
  const defWords = (k: string) => {
    const v = DEFAULT_SETTINGS[defKey(k)] as unknown;
    return typeof v === "boolean" ? (v ? "On" : "Off") : typeof v === "number" || typeof v === "string" ? String(v) : undefined;
  };
  const d = (k: string) => ({ changed: isChanged(k), defaultText: defWords(k), onReset: () => onChange({ [k]: DEFAULT_SETTINGS[defKey(k)] } as Partial<AppSettings>) });
  const defs = {
    changed: (keys: string[]) => keys.filter(isChanged).length,
    /** Puts the defaults back and returns what was there, so the section can offer Undo. */
    reset: (keys: string[]) => {
      const was = Object.fromEntries(keys.filter(isChanged).map((k) => [k, (withDefaults as AppSettings)[defKey(k)]])) as Partial<AppSettings>;
      onChange(Object.fromEntries(Object.keys(was).map((k) => [k, DEFAULT_SETTINGS[defKey(k)]])) as Partial<AppSettings>);
      return was as Record<string, unknown>;
    },
    // Only what still sits at the default comes back: a value changed after the reset is the user's newer choice.
    restore: (was: Record<string, unknown>) => {
      const back = Object.fromEntries(Object.entries(was).filter(([k]) => !isChanged(k)));
      if (Object.keys(back).length) onChange(back as Partial<AppSettings>);
    },
  };
  const [changedOnly, setChangedOnly] = useState(false);
  /** "Restore defaults" (the header): what it said, and the Undo for it (kept for a while). */
  const [restoreNote, setRestoreNote] = useState<{ ok: boolean; text: string; undo?: () => Promise<boolean> } | null>(null);
  useEffect(() => {
    if (!restoreNote) return;
    const t = window.setTimeout(() => setRestoreNote(null), restoreNote.undo ? 20_000 : 6_000);
    return () => window.clearTimeout(t);
  }, [restoreNote]);
  const restoreAll = async () => {
    const r = await restoreDefaults(settings, onApply ?? (async (p) => (onChange(p), true)));
    if (r.status === "cancelled") return;
    if (r.status === "none") return setRestoreNote({ ok: true, text: "Everything is at its default already." });
    if (r.status === "failed") return setRestoreNote({ ok: false, text: `Not restored. ${r.text}` });
    setRestoreNote({ ok: true, text: `Restored ${r.n} ${r.n === 1 ? "setting" : "settings"} to the default.`, undo: r.undo });
  };
  const changedTotal = defs.changed(ALL_RESET_KEYS);
  const projectedRam = ((settings.bufferSeconds * settings.bitrateKbps * 1000) / 8) * 1.6;
  const ramCap = power ? bufferRamCap(power.totalRamBytes, settings.replayRamLimitMb ?? 0) : 0;
  // What a replay of this length needs, and whether it keeps its older part
  // on disk (the same rule as the engine's disk_ring::plan).
  const replayStore = settings.replayStore ?? "auto";
  const replayNeed = ((settings.bufferSeconds * ((settings.bitrateKbps || 0) + (settings.audioKbps || 192)) * 1000) / 8) * 1.3;
  const onDisk =
    replayStore === "disk" ? settings.bufferSeconds > 20
    : replayStore === "memory" ? false
    : replayNeed > Math.min(ramCap || 768 * 2 ** 20, 768 * 2 ** 20);
  const diskPerHour = (((settings.bitrateKbps || 0) + (settings.audioKbps || 192)) * 1000 / 8) * 3600;
  // Game Mode caps the *effective* rate without destroying the saved
  // preference. Integrated GPUs share the die with the game and are capped harder.
  const integratedCap = integrated ? 30 : 60;
  const effectiveFps = settings.performanceMode
    ? Math.min(settings.targetFps, integratedCap)
    : settings.targetFps;

  const micName = settings.micDeviceId
    ? audioDevices.find((d) => d.id === settings.micDeviceId)?.name || "Selected device"
    : `Default (${audioDevices.find((d) => d.isDefault)?.name || "system default"})`;

  const searching = words.length > 0;
  /** What the running replay was started without: these changes wait for a restart (one bar, and each row's own Apply). */
  const pendingRestart: string[] = [];
  if (stats.state !== "idle" && stats.performance_mode !== settings.performanceMode) pendingRestart.push("Light recording");
  if (stats.target_fps > 0 && stats.target_fps !== effectiveFps) pendingRestart.push("Frame rate");
  if (stats.state !== "idle" && settings.monitorIndex !== monitorRan.current) pendingRestart.push("Monitor");
  /** Categories with something to fix (a hotkey another app took, no sound). */
  const attention = new Set<string>();
  const updatesState = useUpdates();
  const updateOut = !!newsFor(updatesState, version, settings.updateTrack).primary;
  if (hotkeyStatus?.keys.some((k) => !k.ok)) attention.add("shortcuts");
  if (stats.audio_error) attention.add("audio");
  const nav = (
    <nav
      ref={navRef}
      aria-label="Settings categories"
      data-testid="settings-nav"
      data-kind="sidebar"
      onKeyDown={(e) => {
        // Arrows walk the categories (up/down in the column, left/right in the narrow row).
        const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
        const all = [...e.currentTarget.querySelectorAll<HTMLButtonElement>("button[data-testid^='settings-cat-']")];
        const i = all.indexOf(document.activeElement as HTMLButtonElement);
        if (i < 0) return;
        const to = e.key === "Home" ? 0 : e.key === "End" ? all.length - 1 : step ? (i + step + all.length) % all.length : -1;
        if (to < 0) return;
        e.preventDefault();
        all[to].focus();
        all[to].click();
      }}
      className="flex gap-1 overflow-x-auto pb-1 md:sticky md:top-0 md:flex-col md:overflow-visible md:pb-0">
      {SETTINGS_CATEGORIES.map((c) => {
        const on = !searching && c.id === category;
        const dim = searching && !hitCats.has(c.id);
        return (
          <button
            key={c.id}
            type="button"
            data-testid={`settings-cat-${c.id}`}
            data-open={`lastshot://settings/${c.id}`}
            data-open-name={`Settings: ${c.title}`}
            aria-current={on ? "page" : undefined}
            onClick={() => {
              setQuery("");
              onPage(c.id);
            }}
            title={c.about}
            className={cn(
              "flex shrink-0 items-center gap-2 rounded-lg px-3 py-1.5 text-left text-[13px] transition-colors md:py-2",
              on ? "bg-accent/15 font-semibold text-accent-fg" : "text-ink-2 hover:bg-surface-3 hover:text-ink",
              dim && "opacity-40",
            )}
          >
            <span className="whitespace-nowrap">{c.title}</span>
            {(changedBy[c.id] ?? 0) > 0 && (
              <span className="ml-auto rounded-full bg-accent/20 px-1.5 text-[10px] font-semibold tabular-nums text-accent-fg" title={`${changedBy[c.id]} changed from the default`} data-testid={`settings-cat-changed-${c.id}`}>
                {changedBy[c.id]}
              </span>
            )}
            {attention.has(c.id) && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-danger" title="Something here needs a look" />}
            {c.id === "app" && updateOut && !attention.has(c.id) && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent" title="A new version of Lastshot is out" data-testid="settings-cat-update" />}
          </button>
        );
      })}
    </nav>
  );
  return (
    <SettingsSearch.Provider value={search}>
    <SettingsPage.Provider value={category}>
    <SettingsReveal.Provider value={rowAt ?? row ?? null}>
    <SettingsDefaults.Provider value={defs}>
    <div className="flex flex-col gap-4 md:flex-row md:items-start">
    <div className="md:w-[200px] md:shrink-0 md:self-stretch">{nav}</div>
    <div className={cn("min-w-0 flex-1", searching ? "settings-flat flex flex-col gap-2" : "space-y-4")} data-show-weak={searching && showWeak ? "" : undefined} ref={panelRef} data-changed-only={changedOnly ? "" : undefined}>
      <div className="sticky top-0 z-10 -mx-1 bg-app px-1 pt-0.5 pb-1 before:pointer-events-none before:absolute before:inset-x-0 before:-top-6 before:h-6 before:bg-app" data-keep-flat style={{ order: -1 }}>
        <div className="flex items-center gap-2 rounded-lg border border-line bg-surface-2 px-3 py-1.5 focus-within:border-accent/60">
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" className="shrink-0 text-ink-4" aria-hidden="true">
            <circle cx="7" cy="7" r="4.5" />
            <path d="M10.5 10.5 14 14" strokeLinecap="round" />
          </svg>
          <input
            ref={searchRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if ((e.key === "ArrowDown" || e.key === "ArrowUp") && query) {
                // Walk the results; the page follows.
                const n = resultRows(panelRef.current, showWeak).length;
                if (n) {
                  e.preventDefault();
                  setActive((a) => {
                    const next = Math.max(0, Math.min(n - 1, a + (e.key === "ArrowDown" ? 1 : -1)));
                    resultRows(panelRef.current, showWeak)[next]?.scrollIntoView({ block: "nearest" });
                    return next;
                  });
                }
              }
              if (e.key === "Enter" && query) {
                // Jump to the highlighted result (the best one first) and focus its control.
                const rowsNow = resultRows(panelRef.current, showWeak);
                const first = rowsNow[Math.min(active, rowsNow.length - 1)];
                if (first) {
                  e.preventDefault();
                  first.scrollIntoView({ behavior: "smooth", block: "center" });
                  first.classList.add("ring-2", "ring-accent/60", "rounded-lg");
                  window.setTimeout(() => first.classList.remove("ring-2", "ring-accent/60", "rounded-lg"), 1800);
                  first.querySelector<HTMLElement>("button, input, select, [role=switch]")?.focus({ preventScroll: true });
                }
              }
              if (e.key === "Escape" && query) {
                e.stopPropagation();
                setQuery("");
              }
            }}
            placeholder={`Search settings${searchKey ? ` (${searchKey})` : ""}`}
            aria-label="Search settings"
            data-testid="settings-search"
            className="min-w-0 flex-1 bg-transparent text-[13px] text-ink outline-none placeholder:text-ink-4"
          />
          {!query && (
            <span className="flex shrink-0 items-center gap-0.5">
              <button type="button" disabled={!appHist.canUndo} onClick={() => stepApp("Undo")} title={appHist.tree.undoLabel ? `Undo: ${appHist.tree.undoLabel}` : "Nothing to undo"} aria-label="Undo a settings change" data-testid="settings-undo" className="rounded border border-line px-1.5 py-0.5 text-[11px] text-ink-3 hover:text-ink disabled:opacity-40">
                ↶
              </button>
              <button type="button" disabled={!appHist.canRedo} onClick={() => stepApp("Redo")} title={appHist.tree.redoLabel ? `Redo: ${appHist.tree.redoLabel}` : "Nothing to redo"} aria-label="Redo a settings change" data-testid="settings-redo" className="rounded border border-line px-1.5 py-0.5 text-[11px] text-ink-3 hover:text-ink disabled:opacity-40">
                ↷
              </button>
              <button type="button" onClick={() => void restoreAll()} title="Put every setting back to how Lastshot comes (your folders, devices and game profiles stay). Asks first; Undo after." aria-label="Restore defaults" data-testid="settings-restore" className="rounded border border-line px-1.5 py-0.5 text-[11px] text-ink-3 hover:text-ink">
                Restore defaults
              </button>
              <button type="button" onClick={() => panel.open("tab", APP_SCOPE_ID)} title={`History tree of settings changes (${keyHint(APP_SCOPE, "history-panel")})`} aria-label="History tree" data-testid="settings-history" className="rounded border border-line px-1.5 py-0.5 text-[11px] text-ink-3 hover:text-ink">
                History
              </button>
            </span>
          )}
          {changedTotal > 0 && !query && (
            <button
              type="button"
              onClick={() => setChangedOnly((v) => !v)}
              aria-pressed={changedOnly}
              title="Show only the settings you changed from the default"
              data-testid="settings-changed-filter"
              className={cn("shrink-0 rounded border px-2 py-0.5 text-[11px]", changedOnly ? "border-accent/60 bg-accent/15 text-accent-fg" : "border-line text-ink-3 hover:text-ink")}
            >
              Changed ({changedTotal})
            </button>
          )}
          {query && !noHits && (
            <span className="shrink-0 text-[11px] text-ink-4" aria-live="polite" data-testid="settings-result-count">
              {strongIds.length} {strongIds.length === 1 ? "result" : "results"}
            </span>
          )}
          {query && (
            <button type="button" onClick={() => setQuery("")} className="rounded px-1.5 text-[12px] text-ink-3 hover:text-ink" aria-label="Clear the search" title="Clear (Esc)">
              ✕
            </button>
          )}
        </div>
        {!query && index.length > 1 && (
          <div className="mt-1.5 flex flex-wrap items-center gap-1" data-testid="settings-index" role="navigation" aria-label="In this page">
            <span className="mr-0.5 text-[11px] text-ink-4">Jump to</span>
            {index.map((x) => (
              <button key={x.id} type="button" onClick={() => jumpTo(x.id)} data-testid={`settings-index-${x.id}`} className="rounded-full border border-line bg-surface-2 px-2.5 py-0.5 text-[11px] text-ink-3 hover:border-accent/50 hover:text-ink">
                {x.title}
              </button>
            ))}
          </div>
        )}
      </div>
      {pendingRestart.length > 0 && (
        <div data-keep-flat style={{ order: -1 }} role="status" data-testid="settings-pending-restart" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-accent/40 bg-accent/10 px-3 py-2 text-[12px] text-ink-2">
          <span>
            <b className="text-ink">Restart needed:</b> {pendingRestart.join(", ")} {pendingRestart.length === 1 ? "applies" : "apply"} when instant replay restarts. What it holds now starts empty.
          </span>
          <button type="button" onClick={() => void applyWithAsk()} className="shrink-0 rounded border border-accent/50 bg-accent/15 px-2.5 py-1 font-semibold text-accent-fg hover:bg-accent/25">
            Apply &amp; restart
          </button>
        </div>
      )}
      {restoreNote && (
        <div data-keep-flat style={{ order: -1 }} role="status" data-testid="settings-restore-note" className={cn("flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-[12px]", restoreNote.ok ? "border-line bg-surface-2 text-ink-2" : "border-danger/40 bg-danger/10 text-danger")}>
          <span>{restoreNote.text}</span>
          <span className="flex items-center gap-2">
            {restoreNote.undo && (
              <button
                type="button"
                className="rounded border border-accent/50 bg-accent/15 px-2.5 py-1 font-semibold text-accent-fg hover:bg-accent/25"
                data-testid="settings-restore-undo"
                onClick={() => {
                  const u = restoreNote.undo!;
                  void u().then((ok) => setRestoreNote({ ok, text: ok ? "Put back." : "Could not put the old settings back." }));
                }}
              >
                Undo
              </button>
            )}
            <CloseX onClick={() => setRestoreNote(null)} className="h-5 w-5" />
          </span>
        </div>
      )}
      {query && noHits && (
        <p className="py-6 text-center text-[12px] text-ink-3" data-testid="settings-no-hits" data-keep-flat>
          Nothing in Settings matches “{query}”. Shortcuts are in{" "}
          <button type="button" data-open="lastshot://settings/shortcuts" onClick={() => { setQuery(""); onPage("shortcuts"); }} className="rounded border border-line px-2 py-0.5 text-ink-2 hover:text-ink">
            Settings › Shortcuts
          </button>
          {helpKey ? ` (${helpKey} shows them all)` : ""}.
          {closest.length > 0 && (
            <span className="mt-2 block">
              Closest:{" "}
              {closest.map((c) => (
                <button key={c} type="button" onClick={() => setQuery(c)} className="mx-1 rounded border border-line px-2 py-0.5 text-ink-2 hover:text-ink">
                  {c}
                </button>
              ))}
            </span>
          )}
        </p>
      )}
      {query && weakCount > 0 && !noHits && (
        <button
          type="button"
          data-keep-flat
          data-testid="settings-show-weak"
          style={{ order: 4999 }}
          onClick={() => setShowWeak((v) => !v)}
          className="mx-auto my-1 rounded-lg border border-line px-3 py-1.5 text-[12px] text-ink-3 hover:text-ink"
        >
          {showWeak ? "Hide the loosely related" : `Show ${weakCount} more loosely related`}
        </button>
      )}
      {/* ---------------------------------------------------------- Recording */}
      <Section
        id="recording" resetKeys={RESET_KEYS.recording}
        title="Instant replay"
        description="The last minutes, kept ready to save with a shortcut."
        advanced={
          <>
            <VideoQualityRows settings={withDefaults} stats={stats} onChange={onChange} />
            <Row {...d("replayRamLimitMb")}
              label="Memory for the replay"
              hint={
                <>
                  Automatic lets the replay use a quarter of your RAM
                  {power ? ` (${formatBytes(bufferRamCap(power.totalRamBytes))})` : ""}. Whatever the limit, Lastshot keeps
                  {power ? ` ${formatBytes(freeFloor(power.totalRamBytes))}` : " some memory"} free for your games: when free
                  memory runs short, the oldest part of the replay goes first (never below 30 s) and it grows back when
                  memory is free again.
                  {power && settings.bitrateKbps > 0 && (
                    <span className="mt-1 block">
                      {formatBytes(ramCap)} holds {fitsLabel(ramCap, settings.bitrateKbps)} at this bitrate.
                    </span>
                  )}
                </>
              }
            >
              <RamLimitInput
                value={settings.replayRamLimitMb ?? 0}
                totalRamBytes={power?.totalRamBytes ?? 0}
                onCommit={(mb) => onChange({ replayRamLimitMb: mb })}
              />
            </Row>
            <Row {...d("replayStore")}
              label="Where the replay is kept"
              hint={
                <>
                  Automatic keeps a replay of a few minutes in memory. A longer one keeps its newest 20 s in memory and
                  the older part on disk, so a 30 or 60 minute replay costs almost no RAM. While it runs, the disk part
                  writes about {formatBytes(diskPerHour)} an hour at this bitrate (fine for any SSD); it is deleted when
                  the replay stops or Lastshot closes, even after a crash, and Lastshot always leaves 3 GB of the drive free.
                  {stats.replay_store_note && <span className="mt-1 block">Now: {stats.replay_store_note}.</span>}
                  {stats.replay_disk_full && (
                    <span className="mt-1 block text-warn">
                      The drive is short of space, so the replay keeps no more there and holds less than its length.
                      Free some space or pick a shorter length.
                    </span>
                  )}
                </>
              }
            >
              <Choice
                options={[
                  { value: "auto" as const, label: "Automatic" },
                  { value: "memory" as const, label: "Memory only", title: "Never writes to disk; a long replay is cut to what memory holds." },
                  { value: "disk" as const, label: "Memory and disk", title: "The older part on disk even for a short replay." },
                ]}
                value={replayStore}
                onPick={(v) => onChange({ replayStore: v })}
              />
            </Row>
            <Row {...d("adaptiveEco")}
              label="Shorter replay on low battery or low memory"
              hint="Keeps a shorter replay while the battery is low or the PC runs short of memory, then goes back by itself."
            >
              <Toggle
                on={settings.adaptiveEco}
                onClick={() => onChange({ adaptiveEco: !settings.adaptiveEco })}
              />
            </Row>
            {settings.adaptiveEco && (
              <>
                <Row {...d("ecoBatteryThresholdPct")} label="On battery, at or below">
                  <RangeField
                    min={5}
                    max={100}
                    step={5}
                    unit="%"
                    value={settings.ecoBatteryThresholdPct}
                    defaultValue={DEFAULT_SETTINGS.ecoBatteryThresholdPct}
                    aria-label="Battery threshold"
                    onCommit={(v) => onChange({ ecoBatteryThresholdPct: v })}
                  />
                </Row>
                <Row {...d("ecoRamFreeGbs")}
                  label="Free memory below"
                  hint={
                    power
                      ? `Now: ${formatBytes(power.availableRamBytes)} free of ${formatBytes(power.totalRamBytes)}${power.onBattery ? `, battery ${power.batteryPercent}%` : ", plugged in"}. It never counts more than 15 % of this PC's memory (${formatBytes(Math.min(settings.ecoRamFreeGbs * 2 ** 30, power.totalRamBytes * 0.15))} here).`
                      : "It never counts more than 15 % of this PC's memory."
                  }
                >
                  <RangeField
                    min={1}
                    max={power ? Math.max(2, Math.floor(power.totalRamBytes / 2 ** 30)) : 16}
                    step={1}
                    fineStep={1}
                    unit=" GB"
                    value={settings.ecoRamFreeGbs}
                    defaultValue={DEFAULT_SETTINGS.ecoRamFreeGbs}
                    aria-label="Free RAM threshold"
                    onCommit={(v) => onChange({ ecoRamFreeGbs: v })}
                  />
                </Row>
              </>
            )}
            <SearchBlock always className="flex flex-wrap items-center justify-between gap-2 py-3">
              <span className="text-[11px] text-ink-3">
                Length and bitrate change live. The rest applies after a restart, and the replay keeps what it holds.
                During a recording, Apply waits until it stops.
              </span>
              <button
                type="button"
                onClick={onRestartEngine}
                className="rounded-lg border border-accent/50 bg-accent/15 px-3.5 py-1.5 text-[12px] font-semibold text-accent-fg transition-colors hover:bg-accent/25"
              >
                Apply &amp; restart recording
              </button>
            </SearchBlock>
            {diagnostics && <SearchBlock className="pb-3">{diagnostics}</SearchBlock>}
          </>
        }
      >
        <Row {...d("bufferSeconds")}
          label="Length"
          hint={
            <>
              {onDisk ? (
                <>
                  Up to 60 minutes. The newest 20 s stay in memory and the older part waits on disk (about
                  {" "}{formatBytes(replayNeed)}), deleted when the replay stops. Save, then cut out what you need in the editor.
                </>
              ) : (
                <>
                  Up to 60 minutes. It only uses memory (about {formatBytes(projectedRam)} now), nothing is written
                  to disk until you save; then cut out what you need in the editor.
                </>
              )}
              {!onDisk && power && projectedRam > ramCap && (
                <span className="mt-1 block text-warn">
                  That is more than the {formatBytes(ramCap)} Lastshot lets the replay use
                  ({settings.replayRamLimitMb ? "your limit" : "a quarter of your RAM"}), so it keeps only
                  {" "}{fitsLabel(ramCap, settings.bitrateKbps)} of it. A lower bitrate
                  (Advanced) or a higher memory limit fits more.
                </span>
              )}
            </>
          }
          below={<BufferLengthInput value={settings.bufferSeconds} onCommit={(s) => onChange({ bufferSeconds: s })} />}
        />
        <Row {...d("performanceMode")}
          label="Light recording for games"
          hint={
            integrated
              ? "Integrated GPU: records at up to 720p/30 so your game keeps its frames."
              : "Records at up to 1080p/60 with a light encoder setting, so your game keeps its frames (the cost: some picture quality). Applies after a restart."
          }
        >
          <Toggle
            on={settings.performanceMode}
            onClick={() => onChange({ performanceMode: !settings.performanceMode })}
          />
          {stats.state !== "idle" && stats.performance_mode !== settings.performanceMode && (
            <button
              type="button"
              onClick={() => void applyWithAsk()}
              title="Changes the recording's size and encoder; applies after a restart"
              data-testid="game-mode-apply"
              className="ml-2 rounded border border-accent/50 bg-accent/15 px-2 py-1 text-[11px] font-semibold text-accent-fg hover:bg-accent/25"
            >
              Apply
            </button>
          )}
        </Row>
        <Row {...d("targetFps")}
          label="Frame rate"
          hint={
            settings.performanceMode && settings.targetFps > effectiveFps
              ? `Light recording for games caps this at ${effectiveFps} FPS right now. Your choice is kept for when it is off.`
              : "Smoother clips at 60 fps and up; 30 fps halves the work for your PC."
          }
        >
          <div className="flex items-center gap-2">
            <Choice
              options={FPS_PRESETS.map((f) => ({ value: f, label: `${f}` }))}
              value={settings.targetFps}
              onPick={(f) => onChange({ targetFps: f })}
            />
            {stats.target_fps > 0 && stats.target_fps !== effectiveFps && (
              <button
                type="button"
                onClick={() => void applyWithAsk()}
                title="The new frame rate starts after a restart"
                className="rounded border border-accent/50 bg-accent/15 px-2 py-1 text-[11px] font-semibold text-accent-fg hover:bg-accent/25"
              >
                Apply
              </button>
            )}
          </div>
        </Row>
        <Row label="Mouse pointer" hint="Show the mouse pointer (cursor) in recordings and replays.">
          <Toggle
            on={settings.captureCursor !== false}
            onClick={() => onChange({ captureCursor: settings.captureCursor === false })}
          />
        </Row>
        {monitors.length > 1 && (
          <Row label="Monitor" hint="Which monitor is recorded. Applies after a restart.">
            <select
              value={settings.monitorIndex}
              onChange={(e) => onChange({ monitorIndex: Number(e.target.value) })}
              className="max-w-[260px] rounded border border-line bg-app px-2.5 py-1.5 text-[11px] text-ink outline-none focus:border-accent"
            >
              {monitors.map((m) => (
                <option key={m.index} value={m.index} className="bg-app">
                  {m.name} ({m.width}×{m.height}){m.primary ? " · primary" : ""}
                </option>
              ))}
            </select>
            {stats.state !== "idle" && settings.monitorIndex !== monitorRan.current && (
              <button
                type="button"
                onClick={() => void applyWithAsk()}
                title="The new monitor is recorded after a restart"
                className="ml-2 rounded border border-accent/50 bg-accent/15 px-2 py-1 text-[11px] font-semibold text-accent-fg hover:bg-accent/25"
              >
                Apply
              </button>
            )}
          </Row>
        )}
        <Row label="Start instant replay with Lastshot">
          <Toggle
            on={settings.autostartBuffer}
            onClick={() => onChange({ autostartBuffer: !settings.autostartBuffer })}
          />
        </Row>
      </Section>

      <Section
        id="save-notice" category="recording" resetKeys={RESET_KEYS.saveNotice}
        title="When a clip is saved"
        description="A small, see-through card in a corner of the screen (bottom right) says every save, recording, screenshot and mark went through, also in games; a failed save is never silent. Not a Windows notification popup or toast: it is left out of captures and never takes the focus."
      >
        <Row {...d("saveCard")}
          label="Card on screen"
          hint="Automatic: the card shows on the desktop and over games in a window; over a full-screen game it goes to your other screen. With one screen and a full-screen game it stays away: the save sound plays, the tray icon gets a dot, and one note lists the saves when you leave the game. Over full-screen games too: off until checked, because it can add latency; pick it to see the card over borderless full screen as well (exclusive full screen never shows windows). Off: Windows notifications say it instead. A failed save always plays the error sound and shows."
        >
          <Choice
            options={[
              { value: "auto" as const, label: "Automatic" },
              { value: "always" as const, label: "Over full-screen games too" },
              { value: "off" as const, label: "Off" },
            ]}
            value={withDefaults.saveCard ?? "auto"}
            onPick={(v) => onChange({ saveCard: v })}
          />
        </Row>
        {(withDefaults.saveCard ?? "auto") !== "off" && (
          <>
            <Row {...d("saveCardCorner")} label="Where" hint="Bottom right by default, above the taskbar. Pick a corner your game keeps clear (the kill feed, the minimap); picking one shows the card there.">
              <Choice
                options={[
                  { value: "top-left" as const, label: "Top left" },
                  { value: "top-middle" as const, label: "Top middle" },
                  { value: "top-right" as const, label: "Top right" },
                  { value: "bottom-left" as const, label: "Bottom left" },
                  { value: "bottom-middle" as const, label: "Bottom middle" },
                  { value: "bottom-right" as const, label: "Bottom right" },
                ]}
                value={withDefaults.saveCardCorner ?? "bottom-right"}
                onPick={(v) => {
                  onChange({ saveCardCorner: v });
                  showCard({ corner: v });
                }}
              />
            </Row>
            <Row {...d("saveCardSize")} label="Size">
              <Choice
                options={[
                  { value: "small" as const, label: "Small" },
                  { value: "normal" as const, label: "Normal" },
                  { value: "large" as const, label: "Large" },
                ]}
                value={withDefaults.saveCardSize ?? "normal"}
                onPick={(v) => {
                  onChange({ saveCardSize: v });
                  showCard({ size: v });
                }}
              />
            </Row>
            <Row {...d("saveCardOpacity")} label="Opacity" hint="How solid the card is. Lower is more transparent, so the game shows through.">
              <RangeField
                min={30}
                max={100}
                step={5}
                unit="%"
                value={withDefaults.saveCardOpacity ?? 80}
                defaultValue={DEFAULT_SETTINGS.saveCardOpacity ?? 80}
                aria-label="How solid the save card is"
                onCommit={(v) => {
                  onChange({ saveCardOpacity: v });
                  showCard({ opacity: v });
                }}
              />
            </Row>
            <Row {...d("saveCardSeconds")} label="Shows for" hint="Warnings and failures stay a little longer.">
              <RangeField
                min={1}
                max={10}
                step={0.5}
                unit=" s"
                value={withDefaults.saveCardSeconds ?? 2}
                defaultValue={DEFAULT_SETTINGS.saveCardSeconds ?? 2}
                aria-label="How long the card shows"
                onCommit={(v) => onChange({ saveCardSeconds: v })}
              />
            </Row>
            <Row {...d("saveCardOff")} label="Show a card for" hint="Clips, recordings, screenshots and marks each have their own switch. A switched-off kind still gets the sound or a Windows notification; a failure always shows.">
              <CardKinds off={withDefaults.saveCardOff ?? []} onChange={(off) => onChange({ saveCardOff: off })} />
            </Row>
            <Row {...d("saveCardNeverGames")} label="Never show over these games" hint="Type a game's name (or pick one of your game folders). These games get the save sound and the summary when you leave them, never the card, even in a window.">
              <NeverGames value={withDefaults.saveCardNeverGames ?? []} onChange={(v) => onChange({ saveCardNeverGames: v })} />
            </Row>
            <SearchBlock className="flex flex-wrap items-center justify-between gap-2 py-3">
              <span className="text-[11px] text-ink-3">The card never takes the focus, a click goes through it, and it is left out of captures. Esc takes the preview away.</span>
              <button type="button" onClick={() => showCard({})} className={SMALL_BTN} data-testid="save-card-show-me">
                Show me
              </button>
            </SearchBlock>
          </>
        )}
        <Row label="Open the last clip" hint="None until you set one. Opens the clip, recording or screenshot you saved last in Lastshot, to trim or share it. While a game holds the screen it opens when you leave the game (the card says so), so the game is never pushed aside.">{hotkeyLink("lastopen")}</Row>
        <Row label="Delete the last clip" hint="None until you set one. Moves the last save to the Recycle Bin without leaving the game, to undo a save you did not want; press it again within 10 s to put it back. Also in the tray, Recent.">{hotkeyLink("lastdelete")}</Row>
        <Row label="Hide the card now" hint="None until you set one. Takes it off the screen at once; it also goes by itself.">{hotkeyLink("cardhide")}</Row>
        <SearchBlock className="flex flex-wrap items-center gap-2 py-3 text-[11px] text-ink-3">
          <span>Related:</span>
          <button type="button" data-open="lastshot://settings/audio#sounds" onClick={() => onPage("audio#sounds")} className="rounded border border-line px-2 py-0.5 text-ink-2 hover:text-ink">
            Sound when a clip is saved
          </button>
          <button type="button" data-open="lastshot://settings/app#app-notifications" onClick={() => onPage("app#app-notifications")} className="rounded border border-line px-2 py-0.5 text-ink-2 hover:text-ink">
            Windows notifications
          </button>
        </SearchBlock>
      </Section>

      <Section id="health" category="recording" title="Checking clips" description="Lastshot looks at a saved clip for a black picture or missing sound.">
        <Row label="Warn about black or silent clips" hint="After a save Lastshot checks the clip for a black or stuck picture or a missing sound track. “No sound” alone is information, never a Windows notification.">
          <Choice
            options={[
              { value: "both" as const, label: "In Lastshot and Windows" },
              { value: "app" as const, label: "In Lastshot only" },
              { value: "off" as const, label: "Off" },
            ]}
            value={settings.clipWarn ?? "both"}
            onPick={(v) => onChange({ clipWarn: v })}
          />
        </Row>
      </Section>

      <Section id="marks" category="recording" resetKeys={RESET_KEYS.marks} title="Marks" description={`One key flags a moment while the replay runs or while you record${settings.hotkeyMark ? ` (${settings.hotkeyMark})` : ""}. Marks go on the clip you save and show on the viewer's seek bar.`}>
        <Row label="Mark key" hint="None until you set one.">{hotkeyLink("mark")}</Row>
        <Row label="Undo the last mark" hint="None until you set one.">{hotkeyLink("unmark")}</Row>
        <Row {...d("marksPreroll")} label="Mark this long before the press" hint="You press a moment after something happens, so the mark goes this many seconds earlier. Applies to the replay and to recordings.">
          <RangeField
            min={0}
            max={30}
            step={1}
            unit=" s"
            value={withDefaults.marksPreroll ?? 5}
            defaultValue={DEFAULT_SETTINGS.marksPreroll ?? 5}
            aria-label="Seconds before the press"
            onCommit={(v) => onChange({ marksPreroll: v })}
          />
        </Row>
        <Row {...d("marksSaveClip")} label="Also save a clip when I mark" hint="Off: a mark only marks, and you save the clip yourself. On: each mark also saves the replay, like the save key.">
          <Toggle on={!!settings.marksSaveClip} onClick={() => onChange({ marksSaveClip: !settings.marksSaveClip })} />
        </Row>
        <Row {...d("marksChime")} label="Tick when I mark" hint="A short audible tick that confirms the mark. Off by default; nothing is drawn over your game either way, and the capture can hear it.">
          <Toggle on={!!settings.marksChime} onClick={() => onChange({ marksChime: !settings.marksChime })} />
        </Row>
      </Section>

      {/* -------------------------------------------------------------- Audio */}
      <Section
        id="audio" resetKeys={RESET_KEYS.audio}
        title="Audio"
        description="What you hear in your clips and recordings."
      >
        <ClipSoundCard stats={stats} gameVolume={settings.gameVolume} micVolume={settings.micVolume} />
        <Row {...d("captureSystemAudio")}
          label="PC sound"
          hint="Everything your PC plays: the game, Discord, music, videos."
        >
          <Toggle
            on={settings.captureSystemAudio}
            onClick={() => onChange({ captureSystemAudio: !settings.captureSystemAudio })}
          />
        </Row>
        {settings.captureSystemAudio && (
          <Row
            label="Whose sound"
            hint="Only the game, or everything except a voice chat like Discord. Needs Windows 10 (2004) or newer."
          >
            <AppAudioPicker
              value={settings.appAudio}
              windowExe={settings.captureSource?.kind === "window" ? settings.captureSource.exe : undefined}
              onChange={(v) => onChange({ appAudio: v })}
              className="flex flex-wrap items-center justify-end gap-1.5 text-[12px]"
            />
          </Row>
        )}
        {settings.captureSystemAudio && (
          <Row {...d("gameVolume")} label="PC sound volume in clips" hint={`${percentDb(settings.gameVolume)}. Only the clip: what you hear doesn't change.`}>
            <RangeField
              min={0}
              max={100}
              step={5}
              unit="%"
              value={settings.gameVolume}
              defaultValue={DEFAULT_SETTINGS.gameVolume}
              aria-label="PC sound volume"
              loudness="percent"
              onLive={(v) => void lastshot.previewAudioVolumes({ game: v })}
              onCommit={(v) => onChange({ gameVolume: v })}
            />
          </Row>
        )}
        <Row {...d("captureMicrophone")}
          label="Microphone"
          hint="Your voice. You can mute it any time from the on-screen control bar."
        >
          <Toggle
            on={settings.captureMicrophone}
            onClick={() => onChange({ captureMicrophone: !settings.captureMicrophone })}
          />
        </Row>
        {settings.captureMicrophone && (
          <>
            <Row label="Which microphone" hint={`In use: ${micName}${stats.audio_mic ? " (active)" : ""}`}>
              <div className="flex items-center gap-2">
                <select
                  className="max-w-[220px] truncate rounded border border-line bg-app px-2.5 py-1.5 text-[11px] text-ink focus:border-accent focus:outline-none"
                  value={settings.micDeviceId || "default"}
                  onChange={(e) => {
                    const val = e.target.value;
                    onChange({ micDeviceId: val === "default" ? null : val });
                  }}
                >
                  <option value="default">Windows default</option>
                  {audioDevices.map((dev) => (
                    <option key={dev.id} value={dev.id}>
                      {dev.name}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={() => void refreshAudioDevices()}
                  title="Look for microphones again"
                  disabled={scanningDevices}
                  className="rounded border border-line bg-surface-2 px-2 py-1 text-[11px] text-ink-3 hover:text-ink disabled:opacity-50"
                >
                  {scanningDevices ? "Looking…" : "Rescan"}
                </button>
              </div>
            </Row>
            <Row {...d("micVolume")}
              label="Microphone volume in clips"
              hint={
                <>
                  {percentDb(settings.micVolume)}. Only the clip: Discord and others hear your mic as before. No mic sound? Windows must allow desktop apps to use the microphone.{" "}
                  <button type="button" onClick={() => void openWindowsPage("microphone").catch(() => undefined)} className="text-accent-fg underline hover:text-ink" data-testid="open-mic-privacy">
                    Open Windows microphone privacy
                  </button>
                </>
              }
            >
              <RangeField
                min={0}
                max={100}
                step={5}
                unit="%"
                value={settings.micVolume}
                defaultValue={DEFAULT_SETTINGS.micVolume}
                aria-label="Microphone volume"
                loudness="percent"
                onLive={(v) => void lastshot.previewAudioVolumes({ mic: v })}
                onCommit={(v) => onChange({ micVolume: v })}
              />
            </Row>
            <Row {...d("cleanVoice")} label="Clean up my voice" hint="Quiets background noise, cuts rumble and evens out loud and soft speech. Clips and recordings only: voice chat hears your mic as it is.">
              <Toggle on={!!settings.cleanVoice} onClick={() => onChange({ cleanVoice: !settings.cleanVoice })} />
            </Row>
          </>
        )}
      </Section>

      <Section id="sounds" category="audio" title="Sounds" description="The dings Lastshot plays. Windows notifications are in App.">
        <Row {...d("playSaveSound")} label="Sound when a clip is saved" hint={`The short ding (chime or beep) after ${settings.hotkeySave}. With PC sound on "everything you hear", the ding is in the next clip too; "Only the game" keeps it out.`}>
          <Toggle
            on={settings.playSaveSound}
            onClick={() => onChange({ playSaveSound: !settings.playSaveSound })}
          />
        </Row>
        <SearchBlock className="flex flex-wrap items-center gap-2 py-2 text-[11px] text-ink-3">
          <span>The card that shows each save is in Instant replay:</span>
          <button type="button" data-open="lastshot://settings/recording#save-notice" onClick={() => onPage("recording#save-notice")} className="rounded border border-line px-2 py-0.5 text-ink-2 hover:text-ink">
            When a clip is saved
          </button>
        </SearchBlock>
      </Section>

      {/* ------------------------------------------------------ Viewer and files */}
      <Section id="viewer" title="Viewer and files" description="How the viewer plays video, audio and pictures, and how Clips lists and opens things. The viewer's own menus change the same values.">
        <Row label="Double-click on a video or picture" hint="In the viewer and on pinned pictures. Zoom switches between fitting the window and 100%.">
          <Choice
            options={[
              { value: "none", label: "Nothing" },
              { value: "fullscreen", label: "Full screen" },
              { value: "playpause", label: "Play / pause" },
              { value: "zoom", label: "Zoom fit / 100%" },
            ]}
            value={settings.mediaDoubleClick ?? "none"}
            onPick={(v) => onChange({ mediaDoubleClick: v as "none" | "fullscreen" | "playpause" | "zoom" })}
          />
        </Row>
        <ViewerRows />
        <SubtitleRows />
      </Section>

      {/* ---------------------------------------------------------- Shortcuts */}
      <Section
        id="hotkeys"
        category="shortcuts"
        title="Global shortcuts"
        description="These work everywhere, also inside full-screen games. Click one, then press the new shortcut."
      >
        {hotkeyCheckFailed && (
          <p role="alert" className="py-1.5 text-[12px] text-danger" data-testid="hotkey-check-failed">
            Could not check the shortcuts, so a key that another app has taken would not show as broken here.{" "}
            <button type="button" onClick={retryHotkeys} className="underline hover:text-ink">
              Try again
            </button>
          </p>
        )}
        <Row label="Save replay">{hotkey("save")}</Row>
        <SaveKeyRows
          keys={settings.saveKeys}
          bufferSeconds={withDefaults.bufferSeconds}
          recording={recording}
          onRecord={(i) => setRecording(`save-${i}`)}
          onSet={setSaveKey}
          status={hotkeyStatus}
          onRetry={retryHotkeys}
          error={snipKeyErr}
        />
        <Row label="Start / stop recording">{hotkey("record")}</Row>
        <Row label="Pause / resume recording">{hotkey("pause")}</Row>
        <Row label="Mark a moment" hint="None until you set one. Works in the replay and in recordings; marks show in the viewer and the Editor timeline.">{hotkey("mark")}</Row>
        <Row label="Undo the last mark" hint="None until you set one. Takes back the last mark in the replay and in a recording.">{hotkey("unmark")}</Row>
        <Row label="Mute mic in clips" hint="None until you set one. Discord and other apps still hear you. To mute every app, use Audio › Devices › Mute mic for all apps.">{hotkey("recmic")}</Row>
        <Row label="Open the last clip" hint="None until you set one. Opens the clip, recording or screenshot you saved last; while a game holds the screen, when you leave the game.">{hotkey("lastopen")}</Row>
        <Row label="Delete the last clip" hint="None until you set one. To the Recycle Bin without leaving the game; press it again within 10 s to put it back.">{hotkey("lastdelete")}</Row>
        <Row label="Hide the card now" hint="None until you set one. Takes the save notice off the screen at once.">{hotkey("cardhide")}</Row>
        <Row label="Capture hub shortcut" hint={hubHint}>{hotkey("snip")}</Row>
        <SnipKeyRow
          row={{ action: "area", label: ACTIONS.area.label, hint: ACTIONS.area.about, suggest: "Alt+Shift+S" }}
          value={settings.snipKeys?.area ?? ""}
          recording={recording === "snip-area"}
          onRecord={() => setRecording("snip-area")}
          onSet={setSnipKey}
          status={hotkeyStatus}
          onRetry={retryHotkeys}
        />
        <Row label="Instant replay on / off">{hotkey("toggle")}</Row>
        {(keysChanged > 0 || keysUndo) && (
          <SearchBlock always className="flex items-center justify-between gap-4 py-3.5">
            <div className="text-[12px] text-ink-3">Reset all shortcuts above to their defaults. Extra save shortcuts and the shortcuts inside the app have their own reset.</div>
            {keysUndo ? (
              <span className="flex items-center gap-2 text-[11px]">
                <span className="text-ink-3" aria-live="polite">Shortcuts reset.</span>
                <button type="button" onClick={undoAllKeys} data-testid="keys-reset-undo" className={SMALL_BTN}>
                  Undo
                </button>
              </span>
            ) : keysSure ? (
              <span className="flex items-center gap-2 text-[11px]">
                <span className="text-ink-3">Reset {keysChanged} {keysChanged === 1 ? "shortcut" : "shortcuts"}?</span>
                <button type="button" onClick={resetAllKeys} data-testid="keys-reset-confirm" className={SMALL_BTN}>
                  Reset
                </button>
                <button type="button" onClick={() => setKeysSure(false)} className="rounded px-1.5 py-0.5 text-ink-3 hover:text-ink">
                  Cancel
                </button>
              </span>
            ) : (
              <button type="button" onClick={() => setKeysSure(true)} data-testid="keys-reset" className={SMALL_BTN}>
                Reset all shortcuts ({keysChanged})
              </button>
            )}
          </SearchBlock>
        )}
      </Section>

      {/* --------------------------------------------------- Screen recording */}
      <Section
        id="screen"
        title="Screen recording"
        description="Records until you stop it. More options has the countdown, pause shortcut, file format and name, and limits."
        advancedLabel="More options"
        advanced={
          <ScreenRecordingMore
            settings={withDefaults}
            onChange={onChange}
            top={
              <>
                <CountdownRow value={withDefaults.recordCountdown} onChange={(v) => onChange({ recordCountdown: v })} />
                <Row label="Pause / resume recording">{hotkeyLink("pause")}</Row>
              </>
            }
          />
        }
      >
        <Row label="Start / stop recording">{hotkeyLink("record")}</Row>
        <Row label="Quality and sound" hint={`${qualitySummary(withDefaults)}. Recording uses the same quality, frame rate and sound as instant replay: one place sets them.`}>
          <button type="button" data-open="lastshot://settings/recording#quality" onClick={() => onPage("recording#quality")} data-testid="screen-quality-link" className="rounded border border-line px-2 py-1 text-[11px] text-ink-3 hover:text-ink" title="Quality is set once, in Instant replay">
            Change in Instant replay
          </button>
        </Row>
        <FolderRow
          label="Recordings folder"
          hint={settings.recordingDir ? "Recordings here still show up in Clips." : "The save folder (same as replays)."}
          path={settings.recordingDir || settings.outputDir}
          isDefault={!settings.recordingDir}
          onOpen={() => onOpenPath(settings.recordingDir || settings.outputDir)}
          onChange={() =>
            void onPickFolder("Where should screen recordings go?").then(
              (d) => d && onChange({ recordingDir: d }),
            )
          }
          onReset={() => onChange({ recordingDir: "" })}
        />
        <Row
          label="On-screen control bar"
          hint="The control bar at the top of the screen with the timer, pause, stop, mute and screenshot. It never shows up in recordings, replays or screenshots."
        >
          <Choice
            options={[
              { value: "recording" as const, label: "While recording" },
              { value: "always" as const, label: "Always" },
              { value: "off" as const, label: "Off" },
            ]}
            value={settings.controlBar}
            onPick={(v) => onChange({ controlBar: v })}
          />
        </Row>
      </Section>

      {/* ------------------------------------------------------------ Sharing */}
      <Section
        id="sharing"
        category="storage"
        title="Sharing"
        description="“Make smaller & copy” makes a smaller copy of a clip and puts it on the clipboard, ready to paste into Discord or anywhere else."
      >
        <Row
          label="Size limit"
          hint="Discord allows 10 MB without Nitro, 50 MB with Nitro Basic and 500 MB with Nitro. If Discord changes that, just change this number."
        >
          <ShareSizeInput value={settings.shareSizeMb} onCommit={(mb) => onChange({ shareSizeMb: mb })} />
        </Row>
      </Section>

      {/* -------------------------------------------------------------- Notes */}
      <Section id="notes" category="storage" title="Notes" description="The Notes tab: plain Markdown files tied to your clips.">
        <NotesSettings />
      </Section>

      {/* ------------------------------------------------------------- Editor */}
      <Section id="editor" title="Editor" description="Defaults for the editor. The editor's own panels change the same values.">
        <EditorRows />
      </Section>

      {/* -------------------------------------------------------- Screenshots */}
      <Section id="snip" resetKeys={RESET_KEYS.snip} title="Screenshots" description="Drag a box, click a window, or press F for the whole screen. Then draw on it, and press Enter.">
        <Row label="Capture hub shortcut" hint={hubHint}>{hotkeyLink("snip")}</Row>
        <SnipKeyRow
          row={{ action: "area", label: ACTIONS.area.label, hint: ACTIONS.area.about, suggest: "Alt+Shift+S" }}
          value={settings.snipKeys?.area ?? ""}
          recording={recording === "snip-area"}
          onRecord={() => setRecording("snip-area")}
          onSet={setSnipKey}
          status={hotkeyStatus}
          onRetry={retryHotkeys}
        />
        <PrintScreenRow areaKey={settings.snipKeys?.area ?? ""} onSet={setSnipKey} status={hotkeyStatus} />
        <SnipKeyRows
          keys={settings.snipKeys}
          recording={recording}
          onRecord={(a) => setRecording(`snip-${a}`)}
          onSet={setSnipKey}
          status={hotkeyStatus}
          onRetry={retryHotkeys}
          error={snipKeyErr}
        />
        {monitors.length > 1 && (
        <Row
          label="Monitors"
          hint={
            (settings.snipScope ?? "auto") === "all"
              ? "Every monitor at once: an area can cross monitors. F takes the monitor under the mouse, Shift+F all of them. Opens a little slower."
              : (settings.snipScope ?? "auto") === "auto"
                ? "The monitor a full-screen game is on, else the one under the mouse. The other monitors are left alone."
                : (settings.snipScope ?? "") === "cursor"
                  ? "Only the monitor under the mouse."
                  : "Always the same monitor."
          }
        >
          <select
            className="max-w-[260px] rounded border border-line bg-app px-2.5 py-1.5 text-[11px] text-ink outline-none focus:border-accent"
            value={settings.snipScope ?? "auto"}
            onChange={(e) => onChange({ snipScope: e.target.value })}
            aria-label="Monitors a screenshot covers"
          >
            <option value="auto">The game's monitor, else the mouse's</option>
            <option value="all">All monitors at once</option>
            <option value="cursor">The monitor under the mouse</option>
            {monitors.map((m) => (
              <option key={m.index} value={`monitor:${m.index}`} className="bg-app">
                {`${m.name} (${m.width}×${m.height})${m.primary ? " · primary" : ""}`}
              </option>
            ))}
          </select>
        </Row>
        )}
        <Row {...d("hubOpens")}
          label="Capture hub shortcut opens"
          hint={
            settings.hubOpens === "shot"
              ? "Straight to picking an area; Tab opens the hub."
              : "The full capture hub over the frozen screen: Save replay, recent clips, every tool. The screenshot is one click or Tab away."
          }
        >
          <select
            className="max-w-[260px] rounded border border-line bg-app px-2.5 py-1.5 text-[11px] text-ink outline-none focus:border-accent"
            value={settings.hubOpens === "shot" ? "shot" : "hub"}
            onChange={(e) => onChange({ hubOpens: e.target.value as "hub" | "shot" })}
            aria-label="What the hub shortcut opens"
          >
            <option value="hub">The full hub</option>
            <option value="shot">The screenshot</option>
          </select>
        </Row>
        <Row
          label="Over full-screen games"
          hint={`Over a game in borderless or windowed full screen the hub draws over the live game without taking its focus. In exclusive full screen Windows lets nothing be drawn over a game: the hub stays hidden, its keys still work (${hubKeyMods(settings.hotkeySnip)}+1 to 4 save a clip, ${hubKeyMods(settings.hotkeySnip)}+P a screenshot, with the save chime), and what they did is told when you leave the game. To see the hub there, set the game to borderless. Draw waits until you leave full screen.`}
        >
          <span className="text-[11px] text-ink-3">Always on</span>
        </Row>
        <Row {...d("snipKeepReady")}
          label="Keep the capture hub ready"
          hint={(settings.snipKeepReady ?? true) ? "Opens at once. Its page stays loaded while hidden, so some memory stays in use all session: turn it off on a PC with little memory." : "Built on each press and freed after: less memory, a second or two to open."}
        >
          <Toggle on={settings.snipKeepReady ?? true} onClick={() => onChange({ snipKeepReady: !(settings.snipKeepReady ?? true) })} />
        </Row>
        <Row {...d("snipPointer")} label="Include the mouse pointer" hint="Draws the pointer, where it was when you pressed the key, into screenshots (for guides). Also in the screenshot tool's ⋯ menu.">
          <Toggle on={settings.snipPointer ?? false} onClick={() => onChange({ snipPointer: !(settings.snipPointer ?? false) })} />
        </Row>
        <Row {...d("snipDelaySecs")} label="Delayed screenshot" hint="How long its key counts down (a big number on the screen, never over a game) before the screenshot opens: time to open a menu or a tooltip. The key again cancels it. In the screenshot tool: 3, 5 and 0 (10 s).">
          <div className="flex items-center gap-2">
            <Choice
              options={[3, 5, 10].map((v) => ({ value: v, label: `${v} s` }))}
              value={[3, 5, 10].includes(settings.snipDelaySecs ?? 5) ? (settings.snipDelaySecs ?? 5) : -1}
              onPick={(v) => onChange({ snipDelaySecs: v })}
            />
            <NumberField
              value={settings.snipDelaySecs ?? 5}
              min={1}
              max={60}
              step={1}
              digits={0}
              unit=" s"
              defaultValue={5}
              onChange={(n) => onChange({ snipDelaySecs: Math.round(n) })}
              aria-label="Seconds before a delayed screenshot (1 to 60)"
              className="w-16 rounded border border-line bg-app px-1.5 py-0.5 text-right text-[11px] text-ink outline-none focus:border-accent"
                testid="settings-snip-delay"
            />
          </div>
        </Row>
        <Row {...d("screenshotCopy")} label="Copy to the clipboard" hint="Ready to paste with Ctrl+V.">
          <Toggle
            on={settings.screenshotCopy}
            onClick={() => onChange({ screenshotCopy: !settings.screenshotCopy })}
          />
        </Row>
        <Row {...d("screenshotAfter")} label="After a screenshot" hint={<>Also pin it: the picture stays on screen as a frame (move it, resize it, make it see-through), for something to look at while you work. It still follows your copy and save choices. Not shown over a full-screen game.</>}>
          <Choice
            options={[
              { value: "" as const, label: "Nothing more" },
              { value: "pin" as const, label: "Pin it" },
            ]}
            value={settings.screenshotAfter === "pin" ? "pin" : ""}
            onPick={(v) => onChange({ screenshotAfter: v })}
          />
        </Row>
        {AFTER_KEYS.map(({ key, label, hint }) => {
          const field = key === "area" ? "snipAfterArea" : key === "last" ? "snipAfterLast" : "snipAfterWindow";
          return (
            <Row key={key} {...d(field)} label={`${label}: after the capture`} hint={<>{`${hint} Copy and Save follow your copy and save choices. Pin keeps the picture on screen. Mark up opens it with the arrow ready. Ask me waits for your click.`}</>} below={<Choice options={AFTER_ACTS} value={afterChoice(settings, key)} onPick={(v) => onChange({ [field]: v === AFTER_DEFAULT[key] ? "" : v } as Partial<AppSettings>)} />} />
          );
        })}
        <Row {...d("snipWindowShadow")} label="Window captures keep the shadow" hint={<>A captured window gets a soft see-through drop shadow round it (PNG with transparency), and clear rounded corners where Windows 11 rounds them. Off: the window alone. Saved as PNG.</>}>
          <Toggle on={settings.snipWindowShadow ?? false} onClick={() => onChange({ snipWindowShadow: !settings.snipWindowShadow })} />
        </Row>
        <Row {...d("snipResize")} label="Resize when saving" hint={<>Saved and copied screenshots are made smaller: a percentage, or a width in px, of the finished picture (a window's shadow included). The ratio is kept, never bigger than the original. The picture in the layer stays full size.</>} below={
          <div className="flex items-center gap-2">
            <Choice
              options={[
                { value: "" as const, label: "As taken" },
                { value: "75%" as const, label: "75%" },
                { value: "50%" as const, label: "50%" },
                { value: "25%" as const, label: "25%" },
                { value: "w" as const, label: "Width (px)" },
              ]}
              value={!settings.snipResize ? "" : settings.snipResize.endsWith("w") ? "w" : ["75%", "50%", "25%"].includes(settings.snipResize) ? (settings.snipResize as "75%") : "w"}
              onPick={(v) => onChange({ snipResize: v === "w" ? "1280w" : v })}
            />
            {(
              <NumberField
                value={settings.snipResize?.endsWith("w") ? parseInt(settings.snipResize, 10) || 1280 : 1280}
                min={16}
                max={16000}
                step={10}
                digits={0}
                unit=" px"
                defaultValue={1280}
                onChange={(n) => onChange({ snipResize: `${Math.round(n)}w` })}
                aria-label="Width in px"
                className="w-16 rounded border border-line bg-app px-1.5 py-0.5 text-right text-[11px] text-ink outline-none focus:border-accent"
                testid="settings-snip-resize-width"
              />
            )}
          </div>
        } />
        <Row {...d("screenshotCopyPath")} label="Put the file's path on the clipboard too" hint="The picture and its path travel together: a chat or an editor pastes the picture, a terminal or a code editor pastes the path. Needs a saved file (turn on Also save as a file, or use Save).">
          <Toggle on={settings.screenshotCopyPath ?? false} onClick={() => onChange({ screenshotCopyPath: !(settings.screenshotCopyPath ?? false) })} />
        </Row>
        {settings.screenshotCopy ? (
          <Row {...d("snipSaveToFolder")} label="Also save as a file" hint="Ctrl+S in the screenshot tool always saves.">
            <Toggle on={settings.snipSaveToFolder} onClick={() => onChange({ snipSaveToFolder: !settings.snipSaveToFolder })} />
          </Row>
        ) : (
          <Row label="Always saved as a file" hint="The clipboard copy is off, so every screenshot is saved to the folder below." />
        )}

        <FolderRow
          label="Screenshots folder"
          path={screenshotsDir(settings)}
          isDefault={!settings.screenshotDir}
          onOpen={onOpenScreenshots}
          onChange={() =>
            void onPickFolder("Where should screenshots go?").then((d) => d && onChange({ screenshotDir: d }))
          }
          onReset={() => onChange({ screenshotDir: "" })}
        />
        <Row {...d("screenshotName")} label="File name" hint={`Tokens: ${SNIP_NAME_TOKENS}. A name that exists gets a number added. Empty = the app, the date and the time.`}>
          <div className="flex flex-col items-end gap-1">
            <input
              type="text"
              value={settings.screenshotName ?? ""}
              placeholder={DEFAULT_SNIP_NAME}
              onChange={(e) => onChange({ screenshotName: e.target.value })}
              spellCheck={false}
              className="w-64 rounded border border-line bg-app px-2 py-1 font-mono text-[12px] text-ink outline-none focus:border-accent"
              aria-label="File name for screenshots"
              data-testid="settings-snip-name"
            />
            <span className="max-w-64 truncate font-mono text-[11px] text-ink-4" data-testid="settings-snip-name-preview">{previewSnipName(settings.screenshotName ?? "")}</span>
          </div>
        </Row>
        <Row {...d("screenshotFormat")}
          label="File format"
          hint={settings.screenshotFormat === "png" ? "PNG keeps every detail." : "JPG files are much smaller. The clipboard copy is always full quality."}
        >
          <Choice
            options={[
              { value: "png" as const, label: "PNG" },
              { value: "jpg" as const, label: "JPG" },
            ]}
            value={settings.screenshotFormat}
            onPick={(f) => onChange({ screenshotFormat: f })}
          />
        </Row>
        {settings.screenshotFormat === "jpg" && (
          <Row {...d("screenshotQuality")} label="JPG quality">
            <RangeField
              min={50}
              max={100}
              step={5}
              fineStep={1}
              value={settings.screenshotQuality}
              unit=""
              defaultValue={DEFAULT_SETTINGS.screenshotQuality}
              aria-label="JPG quality"
              onCommit={(v) => onChange({ screenshotQuality: v })}
            />
          </Row>
        )}
      </Section>

      <Section id="captures" category="snip" title="Capture hub and bars" description="What the hub does when idle, and whether Lastshot's own bars appear in captures.">
        <Row label="Show Lastshot's own bars in captures" hint="Off (best for games and everyday use): the control bar, frames, countdown and drawing tools are left out of every capture. On: they are drawn in too, so a tutorial can show Lastshot itself, and the Windows Snipping Tool can capture them. Applies at once. (Windows' own notifications are drawn by Windows and can't be left out; Lastshot holds them while you record.)">
          <Toggle
            on={settings.showUiInCaptures ?? false}
            onClick={() => onChange({ showUiInCaptures: !(settings.showUiInCaptures ?? false) })}
          />
        </Row>
        <Row label="Where the bars are" hint="Every floating bar (the recording bar, the Draw tools, the screenshot bars) remembers where you dragged it on each screen, and whether it is collapsed or locked. This puts them all back.">
          <button
            type="button"
            onClick={() => void lastshot.floatResetAll().catch(() => undefined)}
            className="rounded border border-line bg-surface-2 px-3 py-1 text-[11.5px] text-ink-2 hover:text-ink"
            data-testid="settings-float-reset"
          >
            Put every bar back
          </button>
        </Row>
        <Row label="Close an idle hub after" hint="The capture hub over the desktop closes itself, with a fade, after this long with no mouse or key and nothing in use (a tool, a pinned panel, a locked bar). Never while you use it.">
          <Choice
            options={[
              { value: 1, label: "1 min" },
              { value: 2, label: "2 min" },
              { value: 5, label: "5 min" },
              { value: 0, label: "Never" },
            ]}
            value={settings.idleHubMinutes ?? 2}
            onPick={(v) => onChange({ idleHubMinutes: v })}
          />
        </Row>
      </Section>

      {/* ------------------------------------------------------ Clips/storage */}
      <Section
        id="storage" resetKeys={RESET_KEYS.storage}
        title="Clips & storage"
        advancedLabel="Advanced & game profiles"
        advanced={
          <>
            <Row {...d("organizeByGame")} label="Sort clips into a folder per game">
              <Toggle
                on={settings.organizeByGame}
                onClick={() => onChange({ organizeByGame: !settings.organizeByGame })}
              />
            </Row>
            <Row {...d("autosaveOnGameExit")} label="Save automatically when a game closes" hint="When a game you played for a while closes (or crashes), Lastshot saves what you played of it, up to the replay's length. Switching away from it saves nothing.">
              <Toggle
                on={settings.autosaveOnGameExit}
                onClick={() => onChange({ autosaveOnGameExit: !settings.autosaveOnGameExit })}
              />
            </Row>
            <Row {...d("privacyPauseWhenUnfocused")}
              label="Pause outside games"
              hint="While a window that is not a game is in front, Lastshot pauses and forgets the replay."
            >
              <Toggle
                on={settings.privacyPauseWhenUnfocused}
                onClick={() => onChange({ privacyPauseWhenUnfocused: !settings.privacyPauseWhenUnfocused })}
              />
            </Row>
            <Row
              label="Open files from outside in"
              hint="A video, picture or song you open from Explorer or Open with: in a viewer window of its own (fast, the main window stays as it is), or in a tab of the main window. Opening from inside Lastshot always uses tabs."
            >
              <Choice
                options={[
                  { value: "window", label: "Own window" },
                  { value: "tab", label: "A tab" },
                ]}
                value={settings.openOutsideIn ?? "window"}
                onPick={(v) => onChange({ openOutsideIn: v as "window" | "tab" })}
              />
            </Row>
            <Row label="Reuse one viewer window" hint="Each file opened from outside goes into the viewer window that is already open (it comes to the front), instead of a new window each time.">
              <Toggle on={settings.reuseViewerWindow ?? false} onClick={() => onChange({ reuseViewerWindow: !(settings.reuseViewerWindow ?? false) })} label="Reuse one viewer window" />
            </Row>
            <Row
              label="Offer Lastshot for videos, pictures and sound"
              hint="Lists Lastshot in Explorer's Open with and in Settings › Default apps (mp4 mov mkv webm m4v, mp3 wav flac m4a aac ogg opus, jpg png gif webp avif bmp). Nothing changes by itself: Windows lets only you pick the default."
            >
              <div className="flex items-center gap-2">
                <button type="button" onClick={() => void lastshot.openDefaultApps()} className="rounded-lg border border-line bg-surface-2 px-3 py-1.5 text-[12px] font-medium text-ink-2 hover:border-line-3 hover:text-ink">
                  Make default…
                </button>
                <Toggle on={settings.registerFileTypes ?? true} onClick={() => onChange({ registerFileTypes: !(settings.registerFileTypes ?? true) })} label="Offer Lastshot for videos, pictures and sound" />
              </div>
            </Row>
            <Row
              label="“Open with Lastshot” in Explorer"
              hint="Adds it to the right-click menu of videos, pictures and sound, so they open in the Lastshot viewer. Nothing becomes the default player."
            >
              <Toggle
                on={settings.explorerOpenWith}
                onClick={() => onChange({ explorerOpenWith: !settings.explorerOpenWith })}
              />
            </Row>
            {(pro.settingsRows?.files ?? []).map((Rows, i) => (
              <Rows key={i} />
            ))}
            {profiles && <SearchBlock className="py-3">{profiles}</SearchBlock>}
          </>
        }
      >
        <Row label="Save folder" hint={shownPath(settings.outputDir)}>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={onOpenFolder}
              className="rounded border border-line bg-surface-2 px-3 py-1 text-[11px] font-medium text-ink hover:border-accent"
            >
              Open
            </button>
            <button
              type="button"
              onClick={onChooseFolder}
              className="rounded border border-line bg-surface-2 px-3 py-1 text-[11px] font-medium text-ink hover:border-accent"
            >
              Change
            </button>
          </div>
        </Row>
        <Row
          label="Added folders"
          hint="Videos here appear in Clips, ready to edit and share. Edits go to the save folder; Delete old clips never touches these folders."
        >
          <button
            type="button"
            onClick={onAddLibraryFolder}
            disabled={settings.libraryFolders.length >= 20}
            className="rounded border border-line bg-surface-2 px-3 py-1 text-[11px] font-medium text-ink hover:border-accent disabled:opacity-50"
          >
            {settings.libraryFolders.length >= 20 ? "20 folders is the limit" : "Add folder"}
          </button>
        </Row>
        {settings.libraryFolders.length > 0 && (
          <ul className="mb-2 space-y-1">
            {settings.libraryFolders.map((f) => (
              <li
                key={f}
                className="flex items-center justify-between gap-2 rounded-md border border-line bg-surface-2 px-2.5 py-1.5 text-[11px] text-ink-2"
              >
                <span className="truncate" title={shownPath(f)}>
                  📁 {shownPath(f)}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setRemovedFolder({ path: f, at: settings.libraryFolders.indexOf(f) });
                    onChange({ libraryFolders: settings.libraryFolders.filter((x) => x !== f) });
                  }}
                  title="Stop showing clips from this folder (the files stay where they are)"
                  className="shrink-0 rounded px-1.5 text-ink-3 hover:text-danger"
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>
        )}
        {removedFolder && (
          <div className="mb-2 flex items-center justify-between gap-2 rounded-md border border-line bg-surface-2 px-2.5 py-1.5 text-[11px] text-ink-2">
            <span className="truncate">Stopped showing {shownPath(removedFolder.path)}. The files stay where they are.</span>
            <button
              type="button"
              onClick={() => {
                const list = settings.libraryFolders.filter((x) => x !== removedFolder.path);
                list.splice(Math.min(removedFolder.at, list.length), 0, removedFolder.path);
                onChange({ libraryFolders: list });
                setRemovedFolder(null);
              }}
              className="shrink-0 rounded px-1.5 font-medium text-accent-fg hover:underline"
            >
              Undo
            </button>
          </div>
        )}
        <Row {...d("autoCleanupDays")}
          label="Delete old clips"
          hint="Runs automatically when Lastshot starts. Old clips in the save folder go to the Recycle Bin (Restore brings them back). Starred clips are never deleted."
          below={
            oldPreview && oldPreview.days === settings.autoCleanupDays ? (
              <p className="text-[11px] text-ink-2">
                {oldPreview.count === 0
                  ? `No clips are older than ${oldPreview.days} days now.`
                  : `${oldPreview.count} clip${oldPreview.count === 1 ? " is" : "s are"} older than ${oldPreview.days} days now (${formatBytes(oldPreview.bytes)}): they move at the next start.`}
              </p>
            ) : undefined
          }
        >
          <PresetOrCustom
            value={settings.autoCleanupDays}
            presets={CLEANUP_PRESETS.map((p) => ({ value: p.days, label: p.label }))}
            key={cleanupKey}
            min={0}
            max={3650}
            step={1}
            unit="days"
            emptyValue={0}
            offAtMin
            onChange={(v) => {
              // 0, a negative number or an empty field is Off; a positive number that would move clips asks first.
              const days = Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
              void retentionAllowed(settings.autoCleanupDays, days, (n) => lastshot.previewOldClips(n), confirmAsk).then((ok) => {
                if (ok) onChange({ autoCleanupDays: days });
                else setCleanupKey((k) => k + 1);
              });
            }}
            aria-label="Delete clips older than"
            className="rounded border border-line bg-app px-2 py-1 text-[11px] text-ink outline-none focus:border-accent"
            fieldClassName="w-16 rounded border border-line bg-app px-2 py-1 text-right font-mono text-[12px] text-ink outline-none focus:border-accent"
          />
        </Row>
        <Row {...d("cleanupMaxGb")} label="Delete old clips above" hint="Runs when Lastshot starts and after saves (at most every 10 minutes): the oldest clips in the save folder go to the Recycle Bin until the rest fit. Starred clips and the clip just saved always stay. When the drive itself runs low, Lastshot says so after a save.">
          <Choice
            options={[0, 25, 50, 100, 250, 500, 1000].map((gb) => ({ value: gb, label: gb ? (gb >= 1000 ? `${gb / 1000} TB` : `${gb} GB`) : "No limit" }))}
            value={settings.cleanupMaxGb ?? 0}
            onPick={(gb) => onChange({ cleanupMaxGb: gb })}
          />
        </Row>
        <Row {...d("openTrimmerAfterSave")} label="Open the clip after saving a replay" hint="It opens in the clip viewer, one click from the editor.">
          <Toggle
            on={settings.openTrimmerAfterSave}
            onClick={() => onChange({ openTrimmerAfterSave: !settings.openTrimmerAfterSave })}
          />
        </Row>
      </Section>

      {/* ---------------------------------------------------------- Shortcuts */}
      <Section
        id="shortcuts"
        title="Shortcuts inside the app"
        description="Shortcuts inside Lastshot's windows. Change, add or remove any of them; the global shortcuts are in “Global shortcuts” above."
      >
        <ShortcutsSettings settings={settings} onChange={onChange} />
      </Section>

      {/* ----------------------------------------------------- Undo & history */}
      <Section id="history" title="Undo & history" description="Every change is a step you can go back to, in every tab. A new change after an undo starts a branch instead of erasing the old way.">
        <HistorySettingsRows />
      </Section>

      <Section id="sharing-note" title="Sharing note" description="What Lastshot remembers about which clips you shared. Private, on this PC only.">
        <ShareLogRows />
      </Section>

      {/* ------------------------------------------------------------ App: look */}
      <Section id="app" resetKeys={RESET_KEYS.appLook} category="app" title="Appearance" description="How Lastshot looks.">
        <Row label="Theme">
          <div role="radiogroup" aria-label="Theme" className="flex rounded-lg border border-line bg-surface-2 p-0.5">
            {(["dark", "light", "system"] as ThemeChoice[]).map((t) => (
              <button
                key={t}
                type="button"
                role="radio"
                aria-checked={theme === t}
                onClick={() => setTheme(t)}
                className={cn(
                  "rounded-md px-3 py-1 text-[12px] font-medium capitalize transition-colors",
                  theme === t ? "bg-accent text-white shadow-sm" : "text-ink-3 hover:bg-surface-4 hover:text-ink",
                )}
              >
                {t}
              </button>
            ))}
          </div>
        </Row>
        <Row {...d("uiScale")} label="Interface size" hint={`Makes every Lastshot window bigger or smaller, on every monitor. Applies when you let go.${sizeKeys.length ? ` ${sizeKeys.join(", ")} change it too.` : ""}`}>
          <RangeField
            min={50}
            max={200}
            step={5}
            fineStep={1}
            unit="%"
            value={Math.round((settings.uiScale ?? 1) * 100)}
            defaultValue={100}
            aria-label="Interface size"
            testid="ui-size"
            onCommit={(v) => onChange({ uiScale: Math.round(v) / 100 })}
          />
        </Row>
        <Row {...d("streamerMode")} label="Streamer mode" hint="Hides folder paths, your Windows user name and the log while you stream or share your screen. Clip names and settings stay visible.">
          <Toggle on={settings.streamerMode} onClick={() => onChange({ streamerMode: !settings.streamerMode })} />
        </Row>
        <Row {...d("alwaysOnTop")} label="Keep the window on top">
          <Toggle on={settings.alwaysOnTop} onClick={() => onChange({ alwaysOnTop: !settings.alwaysOnTop })} />
        </Row>
      </Section>

      {/* ------------------------------------------------------ App: startup, tray */}
      <Section id="app-startup" resetKeys={RESET_KEYS.appStartup} category="app" title="Startup and tray" description="When Lastshot opens, and what stays running in the tray.">
        <Row {...d("launchAtStartup")} label="Start with Windows" hint="Lastshot opens quietly in the tray when you sign in.">
          <Toggle on={settings.launchAtStartup} onClick={() => onChange({ launchAtStartup: !settings.launchAtStartup })} />
        </Row>
        <Row
          {...d("startModules")}
          label="Load tools at start"
          hint="Ticked tools load when Lastshot opens. Unticked ones load the first time you open them (you are asked) and stay until Lastshot closes."
        >
          <div className="flex items-center gap-4">
            {(pro.StudioPage ? (["editor", "studio"] as const) : (["editor"] as const)).map((m) => {
              const on = (settings.startModules ?? []).includes(m);
              return (
                <label key={m} className="flex items-center gap-2 text-[13px] text-ink-2">
                  <Toggle
                    on={on}
                    label={`Load the ${m === "editor" ? "Editor" : "Studio"} at start`}
                    onClick={() => onChange({ startModules: on ? (settings.startModules ?? []).filter((x) => x !== m) : [...(settings.startModules ?? []), m] })}
                  />
                  {m === "editor" ? "Editor" : "Studio"}
                </label>
              );
            })}
          </div>
        </Row>
        <Row {...d("minimizeToTray")} label="Hide to the tray when closing" hint={`Instant replay, shortcuts and the tray keep running. The window gives its memory back and opens again from the tray${settings.hotkeySnip ? `, or from the capture hub (${settings.hotkeySnip})` : ""}.`}>
          <Toggle on={settings.minimizeToTray} onClick={() => onChange({ minimizeToTray: !settings.minimizeToTray })} />
        </Row>
        {settings.minimizeToTray && (
          <Row
            {...d("keepWindowWarm")}
            label="Keep the window ready in the tray"
            hint="Opens at once, but keeps about 150 to 250 MB of memory while you play. Off: the window closes and opens again in about a second."
          >
            <Toggle on={!!settings.keepWindowWarm} onClick={() => onChange({ keepWindowWarm: !settings.keepWindowWarm })} />
          </Row>
        )}
        <StartupRows settings={settings} onChange={onChange} />
      </Section>

      {/* ------------------------------------------------------ App: performance */}
      <Section id="app-performance" resetKeys={RESET_KEYS.appPerf} category="app" title="Performance and memory" description="Keeps Lastshot light while you play, and quick when you are not.">
        <Row
          {...d("resourceGuardMode")}
          label="When the PC runs short"
          hint={
            settings.resourceGuard === false
              ? "Off: Lastshot does not watch memory, the drive or the load. The replay always runs as set."
              : (settings.resourceGuardMode ?? "protect") === "warn"
                ? "Warns when memory, video memory or the drive runs low. Near the limit Lastshot pauses its own extras, then saves and stops a recording. Instant replay always runs as set."
                : "Warns when memory, video memory or the drive runs low. When the game needs the PC, instant replay steps down (half the frame rate, then less bitrate, then a pause) and recovers by itself. A recording is never turned down."
          }
        >
          <Choice
            options={[
              { value: "off", label: "Off" },
              { value: "warn", label: "Warn only", title: "Warnings only; the replay always runs as set" },
              { value: "protect", label: "Lower the replay", title: "Warnings, and the replay steps down while the game needs the PC" },
            ]}
            value={settings.resourceGuard === false ? "off" : (settings.resourceGuardMode ?? "protect")}
            onPick={(v) => onChange(v === "off" ? { resourceGuard: false } : { resourceGuard: true, resourceGuardMode: v as "warn" | "protect" })}
          />
        </Row>
        <Row
          {...d("warmLoading")}
          label="Load ahead while idle"
          hint="While the PC is idle (low CPU and memory use, no game in front) Lastshot loads the capture hub, Settings, the viewer, the editor and your latest clips ahead, so nothing is slow the first time. It waits when you are busy (memory use above 70 %) and never runs over a game. Costs about 5 to 20 MB. Off by default on a PC with 8 GB or less."
        >
          <Toggle on={settings.warmLoading ?? true} onClick={() => onChange({ warmLoading: !(settings.warmLoading ?? true) })} />
        </Row>
        {(settings.warmLoading ?? true) && (
          <Row {...d("warmSkip")} label="What to load ahead" hint="The capture hub: its window and page (about 1 to 3 MB beyond Keep the capture hub ready). Settings and viewer pages: the Settings, viewer, files and editor code in the main window (about 5 to 15 MB while it is open).">
            <Choice
              options={[
                { value: "all", label: "Both" },
                { value: "hub", label: "Capture hub only" },
                { value: "chunks", label: "Settings and viewer pages only" },
              ]}
              value={(settings.warmSkip ?? []).includes("hub") ? "chunks" : (settings.warmSkip ?? []).includes("chunks") ? "hub" : "all"}
              onPick={(v) => onChange({ warmSkip: v === "hub" ? ["chunks"] : v === "chunks" ? ["hub"] : [] })}
            />
          </Row>
        )}
        <Row
          {...d("tabUnloadMinutes")}
          label="Let unused tabs sleep"
          hint="Frees the memory of tabs you have not looked at for a while; click a sleeping tab to wake it. A tab with work running never sleeps."
        >
          <Choice
            options={[0, 10, 30, 60].map((m) => ({ value: m, label: m ? `After ${m} min` : "Never" }))}
            value={settings.tabUnloadMinutes ?? 0}
            onPick={(m) => onChange({ tabUnloadMinutes: m })}
          />
        </Row>
      </Section>

      {/* ------------------------------------------------------ App: notifications */}
      <Section id="app-notifications" resetKeys={RESET_KEYS.appNotify} category="app" title="Notifications" description="The Windows notifications Lastshot sends. Problems always show.">
        <Row {...d("notifyInfo")} label="Tell me when things go fine" hint="Off: no notification for “Clip saved” or something Lastshot put back. Problems and warnings still show.">
          <Toggle on={settings.notifyInfo ?? true} onClick={() => onChange({ notifyInfo: !(settings.notifyInfo ?? true) })} label="Tell me when things go fine" />
        </Row>
        <Row {...d("notifySound")} label="Notifications make a sound" hint="Off: Lastshot's notifications (clip saved, a problem found, a shortcut taken) are silent. On: they play the Windows notification ding.">
          <Toggle on={settings.notifySound ?? false} onClick={() => onChange({ notifySound: !(settings.notifySound ?? false) })} label="Notifications make a sound" />
        </Row>
        <SearchBlock className="flex flex-wrap items-center gap-2 py-2 text-[11px] text-ink-3">
          <span>Saves also show as a small card of Lastshot&rsquo;s own (left out of captures):</span>
          <button type="button" data-open="lastshot://settings/recording#save-notice" onClick={() => onPage("recording#save-notice")} className="rounded border border-line px-2 py-0.5 text-ink-2 hover:text-ink">
            When a clip is saved
          </button>
        </SearchBlock>
        <Row label="Notifications while you record" hint="Windows draws notifications itself, so one would be filmed. Lastshot holds the good news until the recording ends; problems show at once.">
          <span className="text-[11px] text-ink-3">Always</span>
        </Row>
      </Section>

      {/* ------------------------------------------------------ App: updates, maintenance */}
      <UpdatesSection version={version} settings={settings} onChange={onChange} here={updatesHere} />

      {/* ------------------------------------------------------ App: settings file, tools */}
      <Section
        id="app-maintenance"
        category="app"
        title="Settings file and tools"
        description="Keep or move your settings, start over, the log."
        advanced={
          <>
            <StartFreshRow />
            <HealthRows />
            <Row label="Log" hint="What Lastshot did this time, for a bug report. The last 10 are kept.">
              <button
                type="button"
                onClick={() => setLogOpen(true)}
                data-testid="settings-show-log"
                className="rounded-lg border border-line bg-surface-2 px-3 py-1.5 text-[12px] font-medium text-ink-2 hover:border-line-3 hover:text-ink"
              >
                Show the log
              </button>
            </Row>
            <Row
              label="Command line"
              hint="Run Lastshot.exe with one of these from a Stream Deck button, AutoHotkey or a desktop shortcut. It acts at once and nothing opens."
              below={<CommandLineRows />}
            />
          </>
        }
      >
        <Row label="Settings file" hint="Keep your settings, move them to another PC, or start over. Your folders stay as they are.">
          <SettingsFileRow settings={settings} onApply={onApply ?? (async (p) => (onChange(p), true))} />
        </Row>
        <Row label="Quit Lastshot" hint="Stops a recording (the file is kept) and removes the tray icon. It asks first when a recording or a replay would be lost.">
          <button
            type="button"
            onClick={() => void askQuit()}
            className="rounded-lg border border-red-500/30 bg-red-500/10 px-3.5 py-1.5 text-[11px] font-medium text-danger hover:border-red-400 hover:bg-red-500/20"
          >
            Quit
          </button>
        </Row>
      </Section>
      <AboutSection version={version} native={native} monitors={monitors} pref={settings.updateTrack} onShortcuts={() => onPage("shortcuts")} onLog={() => setLogOpen(true)} onOpenClips={onOpenFolder} />
      {<DiscordSection settings={settings} onChange={onChange} d={d} />}
      {logOpen && <LogViewer onClose={() => setLogOpen(false)} />}
      {quitAsk && (
        <ChoiceDialog
          title="Quit Lastshot?"
          body={quitAsk.body}
          choices={[
            ...(quitAsk.canSave ? [{ label: "Save replay, then quit", value: "save", tone: "primary" as const }] : []),
            { label: "Quit", value: "quit", tone: quitAsk.canSave ? undefined : ("danger" as const) },
            { label: "Cancel", value: "cancel" },
          ]}
          onPick={(v) => {
            if (v === "quit") {
              setQuitAsk(null);
              void lastshot.quit();
            } else if (v === "save") {
              // The dialog stays until the save is done (one save at a time); a failure is said in it.
              if (quitSaving.current) return;
              quitSaving.current = true;
              void lastshot
                .saveInstantReplay(undefined, "ui")
                .then(() => lastshot.quit())
                .catch((e) => setQuitAsk({ canSave: false, body: `Could not save the replay. ${errSentence(e)} Lastshot did not quit.` }))
                .finally(() => (quitSaving.current = false));
            } else setQuitAsk(null);
          }}
        />
      )}
    </div>
    </div>
    </SettingsDefaults.Provider>
    </SettingsReveal.Provider>
    </SettingsPage.Provider>
    </SettingsSearch.Provider>
  );
}
