/**
 * Tab names that tell two tabs apart: two "clip.mp4" tabs from different
 * folders show "clip.mp4 · Games" and "clip.mp4 · Desktop" (the browsers'
 * and VS Code's way). Only tabs whose plain names collide get the folder.
 */
import { pageOf, pageTitle } from "./pages";

const parentName = (p: string): string => {
  const parts = p.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean);
  return parts.length > 1 ? parts[parts.length - 2] : "";
};

/** address -> the name to show, for every address in `all` (a tab per entry). */
export function tabLabels(all: string[]): Map<string, string> {
  const plain = all.map((a) => ({ a, t: pageTitle(a) }));
  const count = new Map<string, number>();
  for (const { t } of plain) count.set(t, (count.get(t) ?? 0) + 1);
  const out = new Map<string, string>();
  for (const { a, t } of plain) {
    let label = t;
    if ((count.get(t) ?? 0) > 1) {
      const p = pageOf(a).path;
      const dir = p ? parentName(p) : "";
      if (dir) label = `${t} · ${dir}`;
    }
    out.set(a, label);
  }
  return out;
}

/**
 * Names per tab (not per address): tabs on the same address (a duplicated
 * folder tab) would read the same, so the second and later ones get "(2)", "(3)".
 */
export function tabLabelsById(tabs: { id: string; address: string }[]): Map<string, string> {
  const byAddress = tabLabels(tabs.map((t) => t.address));
  const seen = new Map<string, number>();
  const out = new Map<string, string>();
  for (const { id, address } of tabs) {
    const base = byAddress.get(address) ?? pageTitle(address);
    const n = (seen.get(address) ?? 0) + 1;
    seen.set(address, n);
    out.set(id, n > 1 ? `${base} (${n})` : base);
  }
  return out;
}
