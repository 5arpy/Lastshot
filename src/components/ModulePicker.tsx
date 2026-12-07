/**
 * The first run (APP-MODEL B5): "What do you want Lastshot for?" Every module
 * is a card in plain words with its key and what it costs; the user adds the
 * ones they want. What they add is kept: replay runs, tools get a tab
 * and a place on Home, and a restart opens the same way. Everything left out
 * stays one click away on Home ("Add more").
 */
import { useEffect, useRef, useState } from "react";
import type { AppSettings } from "../lib/types";
import { MODULES, SUGGESTED, costText, type ModuleId } from "../lib/modules";
import { ACTIONS } from "../lib/actions";
import TabIcon from "./TabIcon";
import { CloseX } from "./Popup";
import { cn } from "../utils/cn";
import { t } from "../lib/i18n";
import { WELCOME_DEFAULTS, type WelcomeChoices } from "../lib/firstRun";
import { Portal } from "../lib/layers";

/**
 * mode "first": the first run (welcome words, the Start with Windows and updates switches; Esc keeps what is ticked).
 * mode "edit": Home's Choose… for someone who already uses Lastshot: only the modules, Esc or × closes without a
 * change (2026-12-07: Esc here opened Notes and Clips tabs and turned on Start with Windows).
 */
export default function ModulePicker({
  settings,
  onDone,
  mode = "first",
  onCancel,
}: {
  settings: AppSettings;
  onDone: (picked: ModuleId[], choices: WelcomeChoices) => void;
  mode?: "first" | "edit";
  onCancel?: () => void;
}) {
  const edit = mode === "edit";
  const [choices, setChoices] = useState<WelcomeChoices>(WELCOME_DEFAULTS);
  const [picked, setPicked] = useState<Set<ModuleId>>(() => new Set((settings.modules as ModuleId[] | null | undefined) ?? SUGGESTED));
  const flip = (id: ModuleId) =>
    setPicked((p) => {
      const n = new Set(p);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const done = () => onDone(MODULES.map((m) => m.id).filter((id) => picked.has(id)), choices);
  // The first run: Esc keeps what is ticked. Choose… from Home: Esc and × close without a change.
  const leave = () => (edit && onCancel ? onCancel() : done());
  // Enter confirms wherever the focus is (also after a click on the backdrop); Enter on a card toggles that card.
  const doneRef = useRef(done);
  doneRef.current = done;
  const leaveRef = useRef(leave);
  leaveRef.current = leave;
  // Closed, the focus goes back to what opened it (Home's Choose…), not to the page.
  const opener = useRef<HTMLElement | null>(document.activeElement instanceof HTMLElement ? document.activeElement : null);
  useEffect(
    () => () => {
      const o = opener.current;
      if (o && o.isConnected) requestAnimationFrame(() => o.isConnected && o.focus());
    },
    [],
  );
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const id = e.target instanceof HTMLElement ? (e.target.dataset.testid ?? "") : "";
      const onCard = id.startsWith("pick-") && id !== "pick-done";
      if (e.key === "Escape" || (e.key === "Enter" && !onCard)) {
        e.preventDefault();
        e.stopPropagation();
        if (e.key === "Escape") leaveRef.current();
        else doneRef.current();
      }
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, []);
  return (
    <Portal>
<div className="fixed inset-0 z-[900] grid place-items-center bg-black/55 p-4 backdrop-blur-sm" role="dialog" aria-modal="true" aria-label={edit ? "What you use Lastshot for" : t("welcome.title")} data-testid="module-picker" data-mode={mode} data-kind="dialog">
      <div
        className="relative flex max-h-full w-full max-w-[720px] flex-col overflow-hidden rounded-2xl border border-line bg-surface shadow-2xl"
        onKeyDown={(e) => {
          const step = { ArrowDown: 2, ArrowUp: -2, ArrowRight: 1, ArrowLeft: -1 }[e.key];
          const cards = [...e.currentTarget.querySelectorAll<HTMLElement>("[data-testid^='pick-']:not([data-testid='pick-done'])")];
          const i = cards.indexOf(document.activeElement as HTMLElement);
          if (step && cards.length) {
            e.preventDefault();
            const one = getComputedStyle(cards[0].parentElement!).gridTemplateColumns.split(" ").length < 2;
            const n = i < 0 ? 0 : Math.min(cards.length - 1, Math.max(0, i + (one ? Math.sign(step) : step)));
            cards[n].focus();
          }
        }}
      >
        <div className="border-b border-line px-6 pb-4 pt-5 pr-12">
          <CloseX corner onClick={leave} />
          {edit ? (
            <>
              <h2 className="text-[17px] font-semibold text-ink">What you use Lastshot for</h2>
              <p className="mt-1 text-[12.5px] text-ink-3">Add or remove modules. Only what you change here changes; Esc closes without a change.</p>
            </>
          ) : (
            <>
              <h2 className="text-[17px] font-semibold text-ink">{t("welcome.title")}: what do you want it for?</h2>
              <p className="mt-1 text-[12.5px] text-ink-3">Add what you will use. You can add or remove any of them later on Home. Everything stays on your PC.</p>
              <p className="mt-1 text-[11.5px] text-ink-4">Want Print Screen to take a screenshot? One click in Settings, Screenshots.</p>
            </>
          )}
        </div>
        <div className="grid gap-2 overflow-y-auto p-4 sm:grid-cols-2">
          {MODULES.map((m) => {
            const on = picked.has(m.id);
            const key = m.hotkey ? String(settings[m.hotkey] ?? "") : "";
            return (
              <button
                key={m.id}
                type="button"
                role="checkbox"
                aria-checked={on}
                data-testid={`pick-${m.id}`}
                onClick={() => flip(m.id)}
                className={cn(
                  "flex items-start gap-3 rounded-xl border px-3.5 py-3 text-left transition-colors",
                  on ? "border-accent bg-accent/10" : "border-line bg-surface-2 hover:border-line-3",
                )}
              >
                <TabIcon kind={m.icon} className={cn("mt-0.5 h-5 w-5 shrink-0", on ? "text-accent-fg" : "text-ink-4")} />
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    <span className="whitespace-nowrap text-[13.5px] font-semibold text-ink">{m.name}</span>
                    {key && (
                      <span className="inline-flex items-center gap-1" title={m.action ? ACTIONS[m.action].label : undefined}>
                        <kbd className="rounded border border-line-3 bg-surface px-1.5 font-mono text-[10px] text-ink-2">{key}</kbd>
                        {m.action && <span className="text-[10.5px] text-ink-3">{ACTIONS[m.action].name}</span>}
                      </span>
                    )}
                  </span>
                  <span className="mt-0.5 block text-[12px] leading-snug text-ink-2">{m.about}</span>
                  <span className={cn("mt-1 block text-[11px]", m.kind === "service" ? "text-warn" : "text-ink-4")}>{costText(m, settings)}</span>
                </span>
                <span
                  className={cn(
                    "mt-0.5 shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-semibold",
                    on ? "bg-accent text-white" : "border border-line-3 text-ink-3",
                  )}
                >
                  {on ? "Added" : "Add"}
                </span>
              </button>
            );
          })}
        </div>
        {!edit && (
        <div className="grid gap-2 border-t border-line px-4 py-3 sm:grid-cols-2" data-testid="welcome-switches">
          {(
            [
              ["startWithWindows", t("welcome.startup"), t("welcome.startup.hint")],
              ["checkUpdates", t("welcome.updates"), t("welcome.updates.hint")],
            ] as const
          ).map(([k, name, hint]) => (
            <button
              key={k}
              type="button"
              role="switch"
              aria-checked={choices[k]}
              data-testid={`welcome-${k}`}
              onClick={() => setChoices((c) => ({ ...c, [k]: !c[k] }))}
              className={cn("flex items-start gap-3 rounded-xl border px-3.5 py-2.5 text-left", choices[k] ? "border-accent bg-accent/10" : "border-line bg-surface-2 hover:border-line-3")}
            >
              <span className="min-w-0 flex-1">
                <span className="block text-[13px] font-semibold text-ink">{name}</span>
                <span className="mt-0.5 block text-[11.5px] leading-snug text-ink-3">{hint}</span>
              </span>
              <span className={cn("mt-0.5 shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-semibold", choices[k] ? "bg-accent text-white" : "border border-line-3 text-ink-3")}>{choices[k] ? "On" : "Off"}</span>
            </button>
          ))}
        </div>
        )}
        <div className="flex items-center justify-between gap-3 border-t border-line px-6 py-3.5">
          <span className="text-[12px] text-ink-4">
            {picked.size ? `${picked.size} added. ` : "Nothing added: Lastshot waits in the tray. "}
            {edit ? "Esc closes without a change." : `${t("welcome.keys.more")} Esc keeps these.`}
          </span>
          <button
            type="button"
            autoFocus
            onClick={done}
            data-testid="pick-done"
            className="rounded-lg bg-accent px-5 py-2 text-[13px] font-semibold text-white shadow-sm hover:bg-accent-hover"
          >
            Done
          </button>
        </div>
      </div>
    </div>
</Portal>
  );
}
