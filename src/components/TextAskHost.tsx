import { useState, useSyncExternalStore } from "react";
import { Dialog } from "./Popup";
import { textAskStore } from "../lib/textAsk";
import { NAME_MAX, checkName } from "../lib/checkName";

/** Shows the window's one pending `askText` question (mount once per window, next to ConfirmHost). */
export default function TextAskHost() {
  const ask = useSyncExternalStore(textAskStore.subscribe, textAskStore.get, textAskStore.get);
  if (!ask) return null;
  return <Field key={ask.title + ask.value} />;
}

function Field() {
  const ask = textAskStore.get();
  const [text, setText] = useState(ask?.value ?? "");
  if (!ask) return null;
  const rules = ask.rules;
  const verdict = rules ? checkName(text, { current: ask.value, ...rules }) : null;
  const bad = text.trim() && verdict && !verdict.ok ? verdict.why : null;
  const canGo = !!text.trim() && !bad;
  const go = () => canGo && textAskStore.answer(verdict?.ok ? verdict.value : text);
  return (
    <Dialog title={ask.title} onClose={() => textAskStore.answer(null)} testid="text-ask" className="max-w-[420px]">
      <input
        autoFocus
        data-autofocus=""
        value={text}
        placeholder={ask.placeholder}
        aria-label={ask.title}
        aria-invalid={bad ? true : undefined}
        aria-describedby={bad ? "text-ask-note" : undefined}
        data-bad-text={rules?.free ? "x".repeat((rules.max ?? NAME_MAX) + 1) : "a/b"}
        spellCheck={false}
        onChange={(e) => setText(e.target.value)}
        onFocus={(e) => {
          const dot = ask.stem ? e.currentTarget.value.lastIndexOf(".") : -1;
          e.currentTarget.setSelectionRange(0, dot > 0 ? dot : e.currentTarget.value.length);
        }}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Escape") textAskStore.answer(null); // the box owns Esc, and a dialog has nothing to put back: it ends
          if (e.key === "Enter") go();
        }}
        className="mt-3 w-full rounded-md border border-line-3 bg-app px-2 py-1.5 text-[13px] text-ink outline-none focus:border-accent aria-[invalid=true]:border-danger"
        data-testid="text-ask-field"
      />
      {bad && (
        <p id="text-ask-note" role="alert" data-testid="text-ask-note" className="mt-1.5 text-[11px] leading-snug text-danger">
          {bad}
        </p>
      )}
      <div className="mt-4 flex justify-end gap-2">
        <button type="button" onClick={() => textAskStore.answer(null)} className="rounded-md border border-line bg-surface-2 px-3 py-1.5 text-[12px] text-ink-2 outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-accent">
          Cancel
        </button>
        <button type="button" disabled={!canGo} onClick={go} data-testid="text-ask-go" className="rounded-md bg-accent px-3 py-1.5 text-[12px] font-medium text-white outline-none hover:opacity-90 focus-visible:ring-2 focus-visible:ring-accent-fg disabled:opacity-60">
          {ask.ok}
        </button>
      </div>
    </Dialog>
  );
}
