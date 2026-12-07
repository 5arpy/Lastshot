import { useSyncExternalStore } from "react";
import { DEFAULT_HISTORY_SETTINGS, HISTORY_LIMITS, getHistorySettings, onHistorySettings, setHistorySettings, type HistorySettings } from "../lib/history/settings";
import { allScopes, savedUsage } from "../lib/history/scope";
import { panel } from "../lib/history/panel";
import { keyHint } from "../lib/shortcuts";
import { APP_SCOPE } from "../lib/appKeys";
import NumberField from "./NumberField";
import { Row, Toggle } from "./ui";
import { recordStore } from "../lib/history/ops";

/** The steps say each row by its name on screen (card T15). */
const LABEL: Record<keyof HistorySettings, string> = {
  mode: "Keep every branch (history tree)",
  depth: "Steps kept",
  keep: "Keep history after a restart",
  groupMs: "Group quick steps",
  whenStale: "A step that no longer fits",
  memoryMb: "Memory per history",
  keepKb: "Saved size per history",
};
const WORDS: Partial<Record<keyof HistorySettings, Record<string, string>>> = {
  mode: { tree: "On", linear: "Off" },
  whenStale: { skip: "Skip it and say why", stop: "Stop and say why" },
};

const field = "w-20 rounded border border-line bg-app px-2 py-1 text-right font-mono text-[12px] text-ink outline-none focus:border-accent";

/** Undo and history settings: the tree, how deep, how long it is kept. Saved at once, per PC. */
export default function HistorySettingsRows() {
  const s = useSyncExternalStore(onHistorySettings, getHistorySettings, getHistorySettings);
  const D = DEFAULT_HISTORY_SETTINGS;
  // Every row is one named step of the Settings history (card T14), replayed through the history settings store from any tab and after a restart (T18).
  const set = (p: Partial<HistorySettings>) => {
    const k = Object.keys(p)[0] as keyof HistorySettings;
    recordStore("history", `Undo & history: ${LABEL[k].charAt(0).toLowerCase()}${LABEL[k].slice(1)}`, s as unknown as Record<string, unknown>, p, (q) => void setHistorySettings(q as Partial<HistorySettings>), WORDS[k]);
  };
  const used = savedUsage();
  const key = keyHint(APP_SCOPE, "history-panel");
  const dot = (k: keyof HistorySettings) => ({ changed: s[k] !== D[k], onReset: () => set({ [k]: D[k] } as Partial<HistorySettings>) });
  return (
    <>
      <Row {...dot("mode")} defaultText="Tree" label="Keep every branch (history tree)" hint="On: a new change after an undo starts a branch, and the old way stays in the history tree. Off: a plain undo and redo line (the branches stay saved, hidden, and come back when you turn this on).">
        <Toggle on={s.mode === "tree"} onClick={() => set({ mode: s.mode === "tree" ? "linear" : "tree" })} label="Keep every branch" />
      </Row>
      <Row label="History tree" hint={`See every step as a graph, go to any state, name states. ${key ? `Key: ${key}.` : ""}`}>
        <button type="button" onClick={() => panel.open("tab")} className="rounded-lg border border-line bg-surface-2 px-3 py-1.5 text-[12px] font-medium text-ink-2 hover:border-line-3 hover:text-ink" data-testid="settings-history-open">
          Open it
        </button>
      </Row>
      <Row {...dot("depth")} defaultText={`${D.depth} steps`} label="Steps kept" hint="How many steps each history keeps (an editor project, the Files tab, a screenshot's marks…). Older steps are let go first; named states and the path you are on stay.">
        <NumberField value={s.depth} min={HISTORY_LIMITS.depth.min} max={HISTORY_LIMITS.depth.max} step={10} digits={0} defaultValue={D.depth} onChange={(n) => set({ depth: n })} aria-label="Steps kept per history" className={field} />
      </Row>
      <Row {...dot("keep")} defaultText="On" label="Keep history after a restart" hint="Editor projects and the Clips tab pick up their history where you left it. Saved in this app's data on this PC.">
        <Toggle on={s.keep} onClick={() => set({ keep: !s.keep })} label="Keep history after a restart" />
      </Row>
      <Row {...dot("groupMs")} defaultText={`${D.groupMs} ms`} label="Group quick steps" hint="Steps of the same kind closer together than this count as one (a slider, a burst of arrow keys). 0 keeps every step apart.">
        <NumberField value={s.groupMs} min={HISTORY_LIMITS.groupMs.min} max={HISTORY_LIMITS.groupMs.max} step={50} digits={0} unit=" ms" defaultValue={D.groupMs} onChange={(n) => set({ groupMs: n })} aria-label="Group quick steps within milliseconds" className={field} />
      </Row>
      <Row {...dot("whenStale")} defaultText="Skip it and say why" label="A step that no longer fits" hint="A file was deleted from the Recycle Bin, a name is taken now… Skip it and go on to the next step, or stop and say why.">
        <select value={s.whenStale} onChange={(e) => set({ whenStale: e.target.value as HistorySettings["whenStale"] })} aria-label="A step that no longer fits" className="max-w-[220px] rounded border border-line bg-app px-2.5 py-1.5 text-[11px] text-ink outline-none focus:border-accent">
          <option value="skip">Skip it and say why</option>
          <option value="stop">Stop and say why</option>
        </select>
      </Row>
      <Row {...dot("memoryMb")} defaultText={`${D.memoryMb} MB`} label="Memory per history" hint="Each history stays inside this much memory while the app runs.">
        <NumberField value={s.memoryMb} min={HISTORY_LIMITS.memoryMb.min} max={HISTORY_LIMITS.memoryMb.max} step={8} digits={0} unit=" MB" defaultValue={D.memoryMb} onChange={(n) => set({ memoryMb: n })} aria-label="Memory per history in megabytes" className={field} />
      </Row>
      <Row {...dot("keepKb")} defaultText={`${D.keepKb} KB`} label="Saved size per history" hint={`What one saved history may take on disk. In use now: ${allScopes().length} open, ${used.count} saved (${Math.round(used.bytes / 1024)} KB).`}>
        <NumberField value={s.keepKb} min={HISTORY_LIMITS.keepKb.min} max={HISTORY_LIMITS.keepKb.max} step={64} digits={0} unit=" KB" defaultValue={D.keepKb} onChange={(n) => set({ keepKb: n })} aria-label="Saved size per history in kilobytes" className={field} />
      </Row>
    </>
  );
}
