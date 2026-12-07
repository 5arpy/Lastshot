import PresetOrCustom from "./PresetOrCustom";
import { useEffect, useState } from "react";
import { type AppView, type GuardSettings, type GuardView } from "../lib/devices";
import { SOUND_KEYS, keyClash, soundAccelFromEvent, type SoundKey } from "../lib/soundKeys";
import { cn } from "../utils/cn";
import { loadKeyTable, tableClash, type KeyEntry } from "../lib/keyTable";

const KEY_ID: Record<SoundKey["field"], string> = {
  volUpHotkey: "vol-up",
  volDownHotkey: "vol-down",
  volMuteHotkey: "vol-mute",
  outNextHotkey: "out-next",
  inNextHotkey: "in-next",
  micMuteHotkey: "mic",
};

/**
 * Audio → Keys: global keys for everyday sound. They work in every app and
 * in games without taking focus (Windows' own hotkey call, no keyboard hook).
 * None is set until you choose one.
 */
export default function SoundKeysTab({
  view,
  apps,
  onSave,
}: {
  view: GuardView;
  apps: AppView[];
  onSave: (s: Partial<GuardSettings>, ok?: string) => Promise<void>;
}) {
  const s = view.settings;
  const [recording, setRecording] = useState<SoundKey["field"] | null>(null);
  /** Every Windows-wide key as the backend sees it (read again after each change). */
  const [table, setTable] = useState<KeyEntry[]>([]);
  useEffect(() => {
    let alive = true;
    void loadKeyTable().then((t) => alive && setTable(t));
    return () => {
      alive = false;
    };
  }, [s]);
  const [problem, setProblem] = useState<{ field: SoundKey["field"]; text: string } | null>(null);

  useEffect(() => {
    if (!recording) return;
    const down = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Backspace" || e.key === "Delete") {
        setRecording(null);
        void onSave({ [recording]: "" }, "Key removed");
        return;
      }
      const a = soundAccelFromEvent(e);
      if (a === null) {
        // A bare key or only modifiers so far: keep listening.
        if (!["Control", "Alt", "Shift", "Meta"].includes(e.key)) setProblem({ field: recording, text: "Hold Ctrl, Alt, Shift or Win with the key." });
        return;
      }
      if (a === "__cancel__") {
        setRecording(null);
        setProblem(null);
        return;
      }
      const clash = keyClash(s, recording, a) ?? tableClash(table, KEY_ID[recording], a);
      if (clash) {
        setProblem({ field: recording, text: `${a} is already the key for ${clash}.` });
        return;
      }
      setProblem(null);
      const f = recording;
      setRecording(null);
      void onSave({ [f]: a }, `${SOUND_KEYS.find((k) => k.field === f)?.label}: ${a}`);
    };
    window.addEventListener("keydown", down, true);
    return () => window.removeEventListener("keydown", down, true);
  }, [recording, s, onSave, table]);

  const set = (patch: Partial<GuardSettings>, ok?: string) => void onSave({ ...patch }, ok);
  const names = Array.from(new Set(apps.map((a) => a.exe)));
  if (s.volTarget && !names.some((n) => n.toLowerCase() === s.volTarget.toLowerCase())) names.unshift(s.volTarget);

  return (
    <div className="space-y-3" data-testid="sound-keys">
      <p className="max-w-[760px] text-[12px] text-ink-3">
        Global keys that work over a game without taking focus from it. Click a key box, press the combination, and it is ready. Backspace
        clears it. Pick a combination your games don't use (Ctrl+Alt with Page Up or Page Down is usually free).
      </p>
      <div className="divide-y divide-line rounded-lg border border-line bg-surface-3">
        {SOUND_KEYS.map((k) => (
          <div key={k.field} className="flex flex-wrap items-center justify-between gap-3 px-3 py-2" data-testid={`key-${k.field}`}>
            <div className="min-w-0">
              <div className="text-[13px] text-ink">{k.label}</div>
              <div className="text-[11px] text-ink-4">{k.hint}</div>
              {problem?.field === k.field && (
                <div aria-live="polite" className="text-[11px] text-danger">
                  {problem.text}
                </div>
              )}
            </div>
            <div className="flex items-center gap-2">
              {!s[k.field] && recording !== k.field && (
                <button
                  type="button"
                  onClick={() => {
                    const clash = keyClash(s, k.field, k.example) ?? tableClash(table, KEY_ID[k.field], k.example);
                    if (clash) setProblem({ field: k.field, text: `${k.example} is already the key for ${clash}.` });
                    else void onSave({ [k.field]: k.example }, `${k.label}: ${k.example}`);
                  }}
                  title={`Use ${k.example}`}
                  className="text-[11px] text-accent hover:text-accent-fg"
                >
                  Use {k.example}
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setProblem(null);
                  setRecording(recording === k.field ? null : k.field);
                }}
                aria-label={`Key for ${k.label}`}
                className={cn(
                  "min-w-[120px] rounded-md border px-2.5 py-1 text-center font-mono text-[12px]",
                  recording === k.field ? "border-accent bg-accent/10 text-ink" : "border-line bg-surface-2 text-ink-2 hover:text-ink",
                )}
              >
                {recording === k.field ? "Press the keys…" : s[k.field] || "None"}
              </button>
              {s[k.field] && (
                <button type="button" title="Remove this key" aria-label={`Remove the key for ${k.label}`} onClick={() => set({ [k.field]: "" } as Partial<GuardSettings>, "Key removed")} className="px-1 text-ink-4 hover:text-ink">
                  ✕
                </button>
              )}
            </div>
          </div>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-[12px] text-ink-3">
        <label className="flex items-center gap-2" title="Which app the volume keys change">
          Volume keys change
          <select
            value={s.volTarget}
            onChange={(e) => set({ volTarget: e.target.value }, e.target.value ? `Volume keys change ${e.target.value.replace(/\.exe$/i, "")}` : "Volume keys follow the app in front")}
            className="max-w-[260px] rounded-md border border-line bg-surface-2 px-2 py-1 text-[12px] text-ink"
          >
            <option value="">The app in front (your game)</option>
            {names.map((n) => (
              <option key={n} value={n}>
                {n.replace(/\.exe$/i, "")}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-2">
          Step
          <PresetOrCustom
            value={s.volStep}
            presets={[1, 2, 5, 10, 25].map((n) => ({ value: n, label: `${n}% per press` }))}
            min={1}
            max={50}
            step={1}
            unit="%"
            defaultValue={5}
            onChange={(v) => set({ volStep: v })}
            aria-label="Volume step per press"
            className="rounded-md border border-line bg-surface-2 px-2 py-1 text-[12px] text-ink"
            fieldClassName="w-14 rounded-md border border-line bg-surface-2 px-1.5 py-1 text-right text-[12px] text-ink"
          />
        </label>
      </div>
      <p className="text-[11px] leading-relaxed text-ink-4">
        After a press Lastshot shows the new level once, as a quiet Windows notification (Windows decides whether to show it over a full-screen game; it takes no
        focus). The next-output and next-microphone keys go through the devices in your Default devices order, or through all of them
        if you have not set one; Lastshot's own cables are skipped.
      </p>
    </div>
  );
}
