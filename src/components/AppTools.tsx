import { useEffect, useMemo, useState } from "react";
import { applyControlPrefs, controlPrefs, controlPrefsChanged, resetControlPrefs } from "../lib/valueControl";
import { lastshot, type FreshBackup, type GuardStatus, type RecorderHealth, type StartupStatus } from "../lib/bridge";
import { Row } from "./ui";
import type { AppSettings } from "../lib/types";
import { cn } from "../utils/cn";
import { CloseX, useEscClose } from "./Popup";
import { confirmAsk } from "../lib/confirm";
import { errSentence } from "../lib/errors";
import { DEFAULT_MODULE_PREFS, modulePrefs } from "../fileview/prefs";
import { rememberUndone } from "../lib/settingNames";
import { RESTORE_LABEL, appScope, nameNextSettings, recordApp, skipNextSettings, type RestoreData } from "../lib/history/ops";
import { stepScope } from "../lib/history/panel";
import { Portal } from "../lib/layers";

/** Settings that belong to this PC (folders, devices): import and reset keep them. */
export const MACHINE_FIELDS = ["outputDir", "recordingDir", "screenshotDir", "libraryFolders", "micDeviceId", "micDeviceIds", "snipSaveToFolder"] as const;

/** What an import or a reset applies: everything except this PC's folders and devices. */
export function portableSettings(s: Partial<AppSettings>): Partial<AppSettings> {
  const out: Record<string, unknown> = { ...s };
  for (const k of MACHINE_FIELDS) delete out[k];
  return out as Partial<AppSettings>;
}

/** Reset also keeps the game profiles: they are the user's own work, not options. */
export function resetSettings(defaults: Partial<AppSettings>): Partial<AppSettings> {
  const out: Record<string, unknown> = { ...portableSettings(defaults) };
  delete out.profiles;
  delete out.profileMap;
  return out as Partial<AppSettings>;
}

/** The fields of `next` that differ from `now` (what an import or reset changes). */
export function changedFields(now: Partial<AppSettings>, next: Partial<AppSettings>): string[] {
  const a = now as Record<string, unknown>;
  return Object.keys(next).filter((k) => JSON.stringify(a[k]) !== JSON.stringify((next as Record<string, unknown>)[k]));
}

/** Whether the viewer and Files preferences (kept by the page, not in the settings file) differ from how Lastshot comes. */
export const modulePrefsChanged = (): boolean => JSON.stringify(modulePrefs.get()) !== JSON.stringify(DEFAULT_MODULE_PREFS) || controlPrefsChanged();

export type RestoreOutcome =
  | { status: "none" }
  | { status: "cancelled" }
  | { status: "failed"; text: string }
  | { status: "done"; n: number; prefs: boolean; undo: () => Promise<boolean> };

/**
 * Every setting back to how Lastshot comes: what the settings file holds and the viewer and Files
 * preferences. Folders, devices and game profiles stay. Asks first (counting what changes) and hands
 * back an Undo that puts the old values back (the settings step is also in the history, so Ctrl+Z works).
 */
export async function restoreDefaults(settings: AppSettings, onApply: (p: Partial<AppSettings>) => Promise<boolean>): Promise<RestoreOutcome> {
  let next: Partial<AppSettings>;
  try {
    next = resetSettings(await lastshot.settingsDefaults());
  } catch (e) {
    return { status: "failed", text: errSentence(e) };
  }
  const keys = changedFields(settings, next);
  const prefs = modulePrefsChanged();
  if (!keys.length && !prefs) return { status: "none" };
  const parts = [keys.length ? `${keys.length} setting${keys.length === 1 ? "" : "s"}` : "", prefs ? "the viewer and file-list preferences" : ""].filter(Boolean).join(" and ");
  const yes = await confirmAsk({
    title: "Restore every setting to its default?",
    body: `${parts[0].toUpperCase()}${parts.slice(1)} ${keys.length + (prefs ? 1 : 0) === 1 ? "goes" : "go"} back to how Lastshot comes. Your folders, devices, game profiles and clips stay. Undo is offered right after, and Ctrl+Z works too.`,
    confirmLabel: "Restore defaults",
    danger: true,
  });
  if (!yes) return { status: "cancelled" };
  const was = Object.fromEntries(keys.map((k) => [k, (settings as unknown as Record<string, unknown>)[k]])) as Partial<AppSettings>;
  const prefsWas = modulePrefs.get();
  const controlsWas = controlPrefs();
  // The whole restore is ONE step "Restore defaults" of the Settings history (card T16): the settings
  // and the viewer and file-list preferences, as plain data, so Ctrl+Z, the note's Undo and a restart replay it.
  if (keys.length) skipNextSettings();
  if (keys.length && !(await onApply(next))) return (skipNextSettings(false), { status: "failed", text: "Nothing was changed." });
  if (prefs) (modulePrefs.resetAll(), resetControlPrefs());
  const step: RestoreData = {
    before: was as Record<string, unknown>,
    after: Object.fromEntries(keys.map((k) => [k, (next as Record<string, unknown>)[k]])),
    prefs: prefs ? { modules: prefsWas, controls: controlsWas } : undefined,
  };
  recordApp(RESTORE_LABEL, { kind: "settings.restore", data: step }, { noGroup: true });
  // The Undo toast says how many went back: "Undone: Restore defaults (3 settings)".
  rememberUndone(RESTORE_LABEL, `${RESTORE_LABEL} (${[keys.length ? `${keys.length} setting${keys.length === 1 ? "" : "s"}` : "", prefs ? "viewer and file-list preferences" : ""].filter(Boolean).join(" and ")})`);
  const node = appScope().tree.cur;
  return {
    status: "done",
    n: keys.length + (prefs ? 1 : 0),
    prefs,
    undo: async () => {
      // While the step is the last one, the Undo is that step (one note with Redo); after newer changes, only it is put back.
      const s = appScope();
      if (s.canUndo && s.tree.cur === node) return (await stepScope(s, "undo")).ok !== false;
      if (keys.length) nameNextSettings(`Undo ${RESTORE_LABEL.toLowerCase()}`);
      if (keys.length && !(await onApply(was))) return false;
      if (prefs) (modulePrefs.replaceAll(prefsWas), applyControlPrefs(controlsWas));
      return true;
    },
  };
}

const btn = "rounded-lg border border-line bg-surface-2 px-3 py-1.5 text-[12px] font-medium text-ink-2 transition-colors hover:border-line-3 hover:text-ink disabled:opacity-50";

/** Export, import and reset of the settings (the clip folders stay). */
export function SettingsFileRow({
  settings,
  onApply,
}: {
  settings: AppSettings;
  /** Applies a patch like any change (hotkeys, autostart…); false when it failed (the app said why). */
  onApply: (p: Partial<AppSettings>) => Promise<boolean>;
}) {
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const say = (ok: boolean, text: string) => setNote({ ok, text });
  const exportFile = async () => {
    const { save } = await import("@tauri-apps/plugin-dialog");
    const path = await save({ defaultPath: "Lastshot settings.json", filters: [{ name: "Lastshot settings", extensions: ["json"] }] });
    if (!path) return;
    try {
      await lastshot.settingsExportWith(path, { ...modulePrefs.get(), controls: controlPrefs() });
      say(true, `Saved to ${path} (with the viewer and file-list preferences).`);
    } catch (e) {
      say(false, errSentence(e));
    }
  };
  const importFile = async () => {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const path = await open({ multiple: false, filters: [{ name: "Lastshot settings", extensions: ["json"] }] });
    if (typeof path !== "string") return;
    try {
      const next = portableSettings(await lastshot.settingsReadFile(path));
      const n = changedFields(settings, next).length;
      if (!(await onApply(next))) return say(false, "Not imported: nothing was changed.");
      // The viewer and Files preferences travel in the same file (older files have none).
      const extra = await lastshot.settingsReadExtra(path).catch(() => null);
      const prefs = !!extra && typeof extra === "object";
      if (prefs) (modulePrefs.replaceAll(extra), applyControlPrefs((extra as { controls?: unknown }).controls));
      say(true, n || prefs ? `Imported: ${n} setting${n === 1 ? "" : "s"} changed${prefs ? ", and the viewer and file-list preferences" : ""}. Your folders stay as they are.` : "Imported: it matched your settings already.");
    } catch (e) {
      say(false, errSentence(e));
    }
  };
  const [undo, setUndo] = useState<(() => Promise<boolean>) | null>(null);
  const reset = async () => {
    const r = await restoreDefaults(settings, onApply);
    setUndo(null);
    if (r.status === "cancelled") return;
    if (r.status === "none") return say(true, "Already the built-in settings.");
    if (r.status === "failed") return say(false, `Not reset. ${r.text}`);
    say(true, `Back to the built-in settings (${r.n} changed). Your folders and game profiles stay.`);
    setUndo(() => r.undo);
  };
  return (
    <div className="space-y-1.5 py-1">
      <div className="flex flex-wrap items-center justify-end gap-2">
        <button type="button" className={btn} onClick={() => void exportFile()} title="Save every setting as a file, to keep or to use on another PC">
          Export…
        </button>
        <button type="button" className={btn} onClick={() => void importFile()} title="Use the settings from a file made with Export (your folders stay)">
          Import…
        </button>
        <button
          type="button"
          className={btn}
          onClick={() => void reset()}
          title="Every setting back to how Lastshot comes (your folders, game profiles and clips stay)"
          data-testid="settings-reset"
        >
          Reset all…
        </button>
      </div>
      {note && (
        <p role="status" className={cn("text-right text-[11px]", note.ok ? "text-ink-3" : "text-danger")}>
          {note.text}
          {undo && (
            <button
              type="button"
              className="ml-2 font-medium text-accent-fg hover:underline"
              onClick={() => {
                void undo().then((ok) => {
                  setUndo(null);
                  say(ok, ok ? "Put back." : "Could not put the old settings back.");
                });
              }}
            >
              Undo
            </button>
          )}
        </p>
      )}
    </div>
  );
}

/**
 * Start fresh: Lastshot as on a new install (the first-run picker shows).
 * Everything it kept moves to a backup folder, never deleted, and each
 * backup can be put back from here. Also `Lastshot.exe --reset`.
 */
export function StartFreshRow() {
  const [list, setList] = useState<FreshBackup[]>([]);
  const [all, setAll] = useState(false);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => void lastshot.freshBackups().then(setList, () => setList([])), []);
  const go = async (what: () => Promise<void>) => {
    setBusy(true);
    setErr("");
    try {
      await what();
    } catch (e) {
      setErr(errSentence(e));
      setBusy(false);
    }
  };
  const shown = all ? list : list.slice(0, 3);
  return (
    <Row
      label="Start fresh"
      hint="Lastshot closes and opens as on a new install. Your settings, tabs, layout, stars and editor list move to a backup you can restore here. Clips, shots and recordings stay where they are. Also: Lastshot.exe --reset"
      below={
        list.length || err ? (
          <div className="space-y-1 py-1 text-[12px]" data-testid="fresh-backups">
            {shown.map((b) => (
              <div key={b.name} className="flex items-center justify-end gap-2 text-ink-2">
                <span className="min-w-0 truncate" title={b.path}>
                  {b.unix ? when(b.unix) : b.name}
                  {b.note ? <span className="text-ink-3"> · {b.note}</span> : null}
                </span>
                <button type="button" className={btn} disabled={busy} onClick={() =>
                    void confirmAsk({
                      title: "Close and restore this backup?",
                      body: `Lastshot closes and opens with the settings from ${b.unix ? when(b.unix) : b.name}. What is there now becomes a backup too, so nothing is lost.`,
                      confirmLabel: "Restore",
                    }).then((yes) => {
                      if (yes) void go(() => lastshot.freshRestore(b.name));
                    })
                  } title="Put these settings back (Lastshot closes and opens with them; what is there now becomes a backup too)">
                  Restore
                </button>
              </div>
            ))}
            <div className="flex items-center justify-end gap-3 text-ink-3">
              {list.length > 3 && (
                <button type="button" className="hover:text-ink" onClick={() => setAll(!all)}>
                  {all ? "Fewer" : `All ${list.length} backups`}
                </button>
              )}
              {list[0] && (
                <button type="button" className="hover:text-ink" onClick={() => void lastshot.openFolder(list[0].path.replace(/[\\/][^\\/]+$/, ""))}>
                  Open the backups folder
                </button>
              )}
            </div>
            {err && <p className="text-right text-danger">{err}</p>}
          </div>
        ) : undefined
      }
    >
      <button
        type="button"
        className={btn}
        disabled={busy}
        onClick={() =>
          void confirmAsk({
            title: "Close and start fresh?",
            body: "Lastshot closes and opens as on a new install. Your settings, tabs and layout move to a backup you can restore here. Clips, shots and recordings stay.",
            confirmLabel: "Start fresh",
            danger: true,
          }).then((yes) => {
            if (yes) void go(() => lastshot.freshStart());
          })
        }
        data-testid="fresh-start"
      >
        Start fresh…
      </button>
    </Row>
  );
}

const when = (unix: number) => new Date(unix * 1000).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

/** "Always on": which starters bring Lastshot back, and the last starts. */
export function StartupRows({ settings, onChange }: { settings: AppSettings; onChange: (p: Partial<AppSettings>) => void }) {
  const [st, setSt] = useState<StartupStatus | null>(null);
  const load = () => void lastshot.startupStatus().then(setSt, () => setSt(null));
  useEffect(load, [settings.launchAtStartup]);
  if (!st) return null;
  const last = st.starts[st.starts.length - 1];
  const dot = (ok: boolean) => <span className={ok ? "text-emerald-500" : "text-ink-4"}>{ok ? "\u25CF" : "\u25CB"}</span>;
  const missing = settings.launchAtStartup && (!st.runKey || !st.taskCurrent);
  return (
    <Row
      label="Always on"
      hint="What starts Lastshot again after a restart, a crash or a Windows update, so instant replay is back on within seconds."
      below={
        <div className="space-y-0.5 py-1 text-[12px] text-ink-2" data-testid="settings-startup">
          <div>
            {dot(st.runKey)} Windows sign-in entry &nbsp; {dot(st.taskCurrent)} Task Scheduler (sign-in and unlock) &nbsp; {dot(st.watchdog)} crash watchdog
          </div>
          {last && (
            <div className="text-ink-3">
              Started {when(last.unix)} ({last.kind}), running {Math.max(1, Math.round(st.uptimeSecs / 60))} min.
              {last.previousEndedUnexpectedly ? " The run before it ended without a normal quit (crash, power cut or Windows shutdown)." : ""}
            </div>
          )}
          {missing && <div className="text-warn">A starter is missing. Repair puts it back.</div>}
        </div>
      }
    >
      <button
        type="button"
        className={btn}
        disabled={!settings.launchAtStartup}
        onClick={() => {
          onChange({ launchAtStartup: true });
          window.setTimeout(load, 1500);
        }}
        title="Writes the starters again (needs Start with Windows on)"
      >
        Repair
      </button>
      {!settings.launchAtStartup && <div className="mt-1 max-w-[11rem] text-right text-[11px] text-ink-3">Needs Start with Windows (above).</div>}
    </Row>
  );
}

/** The resource guard's live line (only when it has something to say) and the recorder's last stop. */
export function HealthRows() {
  const [g, setG] = useState<GuardStatus | null>(null);
  const [h, setH] = useState<RecorderHealth | null>(null);
  useEffect(() => {
    const load = () => {
      void lastshot.guardStatus().then(setG, () => setG(null));
      void lastshot.recorderHealth().then(setH, () => setH(null));
    };
    load();
    const t = window.setInterval(load, 4000);
    return () => window.clearInterval(t);
  }, []);
  if (!g && !h) return null;
  const ls = h?.lastStop;
  return (
    <>
      <Row
        label="Right now"
        hint="Memory, processor, graphics card and the recording drive, read every few seconds."
        below={
          <div className="space-y-0.5 py-1 text-[12px]" data-testid="settings-guard">
            {g && g.on && (
              <div className="text-ink-3">
                Memory {Math.round(g.ramPct)}% &middot; processor {Math.round(g.cpuPct)}%
                {g.gpuPct != null ? <> &middot; graphics {Math.round(g.gpuPct)}%</> : null}
                {g.vramPct != null ? <> &middot; video memory {Math.round(g.vramPct)}%</> : null}
                {g.diskFreeGb != null ? <> &middot; drive {g.diskFreeGb.toFixed(0)} GB free</> : null}
              </div>
            )}
            {g?.lines.map((l) => (
              <div key={l} className={g.level >= 2 ? "text-danger" : "text-warn"}>
                {l}
              </div>
            ))}
            {g?.lastAction && <div className="text-ink-3">{g.lastAction}</div>}
          </div>
        }
      />
      <Row
        label="Recording health"
        hint="How the last stop went, and whether a part is stuck."
        below={
          <div className="space-y-0.5 py-1 text-[12px]" data-testid="settings-recorder-health">
            {ls ? (
              <div className="text-ink-3">
                Last stop {when(ls.at)}: {ls.totalMs} ms (recording {ls.recordingMs}, sound {ls.soundMs}, capture {ls.captureMs}).
              </div>
            ) : (
              <div className="text-ink-3">No stop yet this time.</div>
            )}
            {ls && ls.stuck.length > 0 && <div className="text-warn">Did not end in time: {ls.stuck.join("; ")}.</div>}
            {h?.stuckNow && <div className="text-danger">Still stuck: {h.stuckNow}</div>}
          </div>
        }
      />
    </>
  );
}

/** The command-line flags, each with a copy button (Stream Deck, AutoHotkey, shortcuts). */
export function CommandLineRows() {
  const [info, setInfo] = useState<{ exe: string; flags: { flag: string; what: string }[] } | null>(null);
  const [copied, setCopied] = useState("");
  useEffect(() => {
    void lastshot.cliInfo().then(setInfo, () => setInfo(null));
  }, []);
  if (!info) return null;
  const line = (flag: string) => `"${info.exe}" ${flag}`;
  const copy = (flag: string) => {
    void navigator.clipboard.writeText(line(flag)).then(() => {
      setCopied(flag);
      window.setTimeout(() => setCopied((c) => (c === flag ? "" : c)), 1500);
    });
  };
  return (
    <div className="space-y-1 py-1" data-testid="settings-cli">
      {info.flags.map((f) => (
        <div key={f.flag} className="flex items-center gap-2 text-[12px]">
          <code className="w-[120px] shrink-0 font-mono text-[11px] text-ink">{f.flag}</code>
          <span className="min-w-0 flex-1 truncate text-ink-3">{f.what}</span>
          <button type="button" className="rounded px-2 py-0.5 text-[11px] text-ink-3 hover:bg-surface-4 hover:text-ink" onClick={() => copy(f.flag)} title={line(f.flag)}>
            {copied === f.flag ? "Copied" : "Copy"}
          </button>
        </div>
      ))}
    </div>
  );
}

/** This start's log, newest at the bottom; "Only problems" keeps warnings and errors. */
export function LogViewer({ onClose }: { onClose: () => void }) {
  useEscClose(onClose);
  const [view, setView] = useState<{ path: string; text: string; cut: boolean } | null>(null);
  const [problems, setProblems] = useState(false);
  const [q, setQ] = useState("");
  const load = () => void lastshot.logView(512).then(setView, (e) => setView({ path: "", text: errSentence(e), cut: false }));
  useEffect(load, []);
  const lines = useMemo(() => {
    const all = (view?.text ?? "").split(/\r?\n/).filter(Boolean);
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    return all.filter((l) => (!problems || /\b(WARN|ERROR)\b/.test(l)) && words.every((w) => l.toLowerCase().includes(w)));
  }, [view, problems, q]);
  const box = (el: HTMLPreElement | null) => {
    if (el) el.scrollTop = el.scrollHeight;
  };
  return (
    <Portal>
<div
      className="fixed inset-0 z-[900] flex items-center justify-center bg-black/45 p-6"
      role="dialog"
      aria-modal="true"
      aria-label="Log"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onClose();
        }
      }}
      data-testid="log-viewer"
    >
      <div className="panel flex h-[78vh] w-full max-w-[1000px] flex-col overflow-hidden rounded-xl border border-line-3 shadow-2xl">
        <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2.5">
          <h3 className="text-[13px] font-semibold text-ink">Log</h3>
          <span className="min-w-0 flex-1 truncate text-[11px] text-ink-4" title={view?.path}>
            {view?.path ? `${view.path}${view.cut ? " (its last 512 KB)" : ""}` : "Logs go to the console in this build."}
          </span>
          <input
            autoFocus
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Filter…"
            aria-label="Filter the log"
            className="w-40 rounded-md border border-line bg-surface-2 px-2 py-1 text-[12px] text-ink outline-none"
          />
          <label className="flex items-center gap-1.5 text-[12px] text-ink-2">
            <input type="checkbox" checked={problems} onChange={(e) => setProblems(e.target.checked)} />
            Only problems
          </label>
          <button type="button" className={btn} onClick={load}>
            Refresh
          </button>
          <button type="button" className={btn} onClick={() => void navigator.clipboard.writeText(lines.join("\n"))} title="Copy the lines shown (to paste in a bug report)">
            Copy
          </button>
          <button type="button" className={btn} onClick={() => void lastshot.openLogFolder()} title="The last 10 logs">
            Folder
          </button>
          <CloseX onClick={onClose} />
        </div>
        <pre ref={box} className="min-h-0 flex-1 overflow-auto px-4 py-2 font-mono text-[11px] leading-[1.45] whitespace-pre-wrap text-ink-2 select-text">
          {lines.length ? lines.join("\n") : view ? "Nothing to show." : "Loading…"}
        </pre>
        <p className="border-t border-line px-4 py-1.5 text-[11px] text-ink-4">
          Logs stay on this PC. Before sharing one, look it over: it can name your folders and apps.
        </p>
      </div>
    </div>
</Portal>
  );
}
