/**
 * `askText(...)`: the one way any code asks for a short text (a new name, a
 * tag), like `confirmAsk` for yes/no. One question per window, shown by
 * `TextAskHost`; a second one while one is open answers the first with null.
 * Used by the shared clip actions (Rename, Tag) on surfaces with no field of their own.
 */
import type { NameRules } from "./checkName";

export interface TextAskOpts {
  title: string;
  /** The primary button names the act: "Rename", "Add tag". */
  ok: string;
  /** What the field starts with (selected, so typing replaces it). */
  value?: string;
  placeholder?: string;
  /** Selects only the part before the extension (a file name). */
  stem?: boolean;
  /** The name rules (checkName): a problem is said inside the dialog and the button waits. Omit for free text. */
  rules?: NameRules;
}
interface Pending extends TextAskOpts {
  resolve: (text: string | null) => void;
}
let current: Pending | null = null;
const subs = new Set<() => void>();
const emit = () => subs.forEach((f) => f());

export const textAskStore = {
  get: () => current,
  subscribe: (f: () => void) => {
    subs.add(f);
    return () => void subs.delete(f);
  },
  answer: (text: string | null) => {
    const a = current;
    current = null;
    emit();
    a?.resolve(text);
  },
};

export function askText(opts: TextAskOpts): Promise<string | null> {
  if (current) textAskStore.answer(null);
  return new Promise((resolve) => {
    current = { ...opts, resolve };
    emit();
  });
}
