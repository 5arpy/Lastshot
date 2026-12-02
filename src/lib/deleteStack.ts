/** The last few deletes a hub card can take back, newest last. */
export interface Deleted {
  paths: string[];
  name: string;
}

export const UNDO_DEPTH = 5;

/** Adds a delete; only the newest `UNDO_DEPTH` are kept. */
export function pushDeleted(stack: Deleted[], item: Deleted, depth = UNDO_DEPTH): Deleted[] {
  return [...stack, item].slice(-depth);
}

/** The newest delete and what is left. */
export function popDeleted(stack: Deleted[]): { item: Deleted | null; rest: Deleted[] } {
  return stack.length ? { item: stack[stack.length - 1], rest: stack.slice(0, -1) } : { item: null, rest: stack };
}
