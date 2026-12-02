/**
 * The Compare window's one pending ask (two clips). Shown by `ShareHost`, so any
 * surface (the library's selection bar, the viewer, the clip menu) only says WHICH
 * two clips, never how the window looks.
 */
export interface CompareAsk {
  a: string;
  b: string;
  /** The library's own frame rates when known (frame-step uses the faster one). */
  fpsA?: number;
  fpsB?: number;
}

let current: CompareAsk | null = null;
const subs = new Set<() => void>();
const emit = () => subs.forEach((f) => f());

export const compareStore = {
  get: () => current,
  subscribe: (f: () => void) => {
    subs.add(f);
    return () => void subs.delete(f);
  },
  open: (a: CompareAsk) => {
    current = a;
    emit();
  },
  close: () => {
    current = null;
    emit();
  },
};

export const openCompare = (a: CompareAsk) => compareStore.open(a);
