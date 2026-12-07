/**
 * "The Editor is off. Turn it on?": the answer to any request for a heavy
 * module that is not loaded (Open in editor, a project file, Home, the tray,
 * the command line). Turn on loads it until Lastshot quits and finishes what
 * was asked; Always on keeps it in "Start with Lastshot".
 *
 * It is a card in the corner, not a modal: the window stays usable while it
 * waits (a request that nobody answers just waits). When nothing else has the
 * focus, the card takes it (Enter turns it on, Esc dismisses); a text field
 * someone is typing in is never interrupted (Tab reaches the card).
 */
import { useEffect, useRef } from "react";
import { moduleInfo } from "../lib/modules";
import { cn } from "../utils/cn";
import { CloseX } from "./Popup";
import { Portal } from "../lib/layers";

export default function ModuleAsk({ module, waiting = 1, onAnswer }: { module: string; waiting?: number; onAnswer: (a: "once" | "always" | "cancel") => void }) {
  const name = moduleInfo(module)?.name ?? module;
  const box = useRef<HTMLDivElement | null>(null);
  const ref = useRef(onAnswer);
  ref.current = onAnswer;
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (!box.current?.contains(document.activeElement)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        ref.current("cancel");
      } else if (e.key === "Enter" && !e.repeat && document.activeElement?.tagName !== "BUTTON") {
        // On a button Enter already presses that button.
        e.preventDefault();
        e.stopPropagation();
        ref.current("once");
      }
    };
    window.addEventListener("keydown", key, true);
    // A keyboard way in: with nothing focused the card takes the focus (on its main button).
    const a = document.activeElement;
    if ((!a || a === document.body) && document.hasFocus()) box.current?.querySelector<HTMLButtonElement>('[data-testid="module-ask-on"]')?.focus();
    return () => window.removeEventListener("keydown", key, true);
  }, []);
  const btn = "rounded-lg border px-3 py-1.5 text-[12.5px] font-medium transition-colors";
  return (
    <Portal>
<div
      ref={box}
      className="fixed bottom-4 right-4 z-[950] w-[min(380px,calc(100vw-32px))] rounded-2xl border border-line bg-surface p-4 shadow-2xl"
      role="alertdialog"
      aria-label={`Turn on ${name}?`}
      data-testid="module-ask"
      data-kind="dialog"
    >
      <CloseX corner onClick={() => onAnswer("cancel")} />
      <h2 className="pr-8 text-[14.5px] font-semibold text-ink">Turn on {name}?</h2>
      <p className="mt-1 text-[12px] text-ink-3">
        Lastshot starts without it to stay light. It loads now and stays until Lastshot closes.
        {waiting > 1 ? ` ${waiting} things are waiting for it.` : ""}
      </p>
      <div className="mt-3 flex flex-wrap justify-end gap-2">
        <button type="button" data-testid="module-ask-cancel" className={cn(btn, "border-line text-ink-2 hover:bg-white/5")} onClick={() => onAnswer("cancel")}>
          Not now
        </button>
        <button type="button" data-testid="module-ask-always" className={cn(btn, "border-line text-ink hover:bg-white/5")} title="Also turns it on at every start (Settings, Start with Lastshot, undoes this)" onClick={() => onAnswer("always")}>
          Always on
        </button>
        <button type="button" data-testid="module-ask-on" className={cn(btn, "border-accent bg-accent text-white hover:opacity-90")} onClick={() => onAnswer("once")}>
          Turn on
        </button>
      </div>
    </div>
</Portal>
  );
}
