/**
 * The backend's table of Windows-wide keys (id, name, combination): the
 * clash checks in the pages read it, so they say what the backend will.
 * Empty in a plain browser (the pages' own lists apply there).
 */
import { isTauri } from "./bridge";
import { normalizeCombo } from "./shortcuts";

export interface KeyEntry {
  id: string;
  name: string;
  accel: string;
}

export async function loadKeyTable(): Promise<KeyEntry[]> {
  const t = window.__TAURI__;
  if (!isTauri() || !t) return [];
  try {
    return await t.core.invoke<KeyEntry[]>("key_table");
  } catch {
    return [];
  }
}

const norm = (a: string) => normalizeCombo(a.replace(/\bWin\b/g, "Meta"));

/** The name of another key in `table` that already has `accel` (`ownId` is the one being set), or null. */
export function tableClash(table: KeyEntry[], ownId: string, accel: string): string | null {
  const c = norm(accel);
  if (!c) return null;
  return table.find((k) => k.id !== ownId && !!k.accel && norm(k.accel) === c)?.name ?? null;
}
