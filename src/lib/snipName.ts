/**
 * The name of a saved screenshot, as Settings shows it. The real name is made
 * in Rust (`snip_name.rs`) with the same tokens as the viewer's picture names
 * (`src/viewer/shotName.ts`) plus `{app}`; this renders the same template for
 * the example under the field.
 */
import { renderShotName } from "../viewer/shotName";

export const DEFAULT_SNIP_NAME = "{app} {date} {clock}";

/** What the settings field's help lists. */
export const SNIP_NAME_TOKENS = "{app} the game or app in front, {date} 2026-12-01, {clock} 14-05-33, {stamp} both, {w} {h} the size, {n} a running number (001, 002...)";

export function previewSnipName(template: string, app = "Roblox"): string {
  const t = (template.trim() || DEFAULT_SNIP_NAME).replace(/\{app\}/gi, "{name}");
  return `${renderShotName(t, { name: app, w: 1920, h: 1080, now: new Date(2026, 11, 1, 14, 5, 33), n: 1 })}.png`;
}
