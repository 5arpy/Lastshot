/**
 * `confirmAsk(...)`: the one way any code asks "are you sure?" (replaces
 * window.confirm, which the WebView2 shell may swallow). One question per
 * window, shown by `ConfirmHost`; a second question while one is open answers
 * the first No, so no promise hangs and nothing runs twice.
 */
export interface ConfirmOpts {
  title: string;
  body?: string;
  /** Names the act: "Pop out 12 pictures". */
  confirmLabel: string;
  danger?: boolean;
}
interface Pending extends ConfirmOpts {
  resolve: (yes: boolean) => void;
}
let current: Pending | null = null;
const subs = new Set<() => void>();
const emit = () => subs.forEach((f) => f());

export const confirmStore = {
  get: () => current,
  subscribe: (f: () => void) => {
    subs.add(f);
    return () => void subs.delete(f);
  },
  answer: (yes: boolean) => {
    const a = current;
    current = null;
    emit();
    a?.resolve(yes);
  },
};

export function confirmAsk(opts: ConfirmOpts): Promise<boolean> {
  if (current) confirmStore.answer(false);
  return new Promise((resolve) => {
    current = { ...opts, resolve };
    emit();
  });
}
