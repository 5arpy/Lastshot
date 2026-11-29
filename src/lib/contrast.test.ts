/**
 * Muted text must read: the ink-3 and ink-4 tokens and the accent text reach
 * 4.5:1 on every surface they sit on, in the light and the soft dark palette
 * (WCAG AA for normal text). Read straight from index.css, so a token change
 * that breaks it fails here.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(join(__dirname, "..", "index.css"), "utf8");
const at = css.indexOf("color-scheme: dark");
const palettes = { light: css.slice(0, at), dark: css.slice(at) };

const token = (block: string, name: string) => {
  const m = block.match(new RegExp(`--color-${name}: *(#[0-9a-fA-F]{6})`));
  if (!m) throw new Error(`token ${name} missing`);
  return m[1];
};
const lum = (hex: string) => {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
};
const ratio = (a: string, b: string) => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

describe("text contrast", () => {
  for (const [theme, block] of Object.entries(palettes)) {
    for (const fg of ["ink-3", "ink-4"]) {
      for (const bg of ["surface", "surface-2", "surface-3", "surface-4"]) {
        it(`${theme}: ${fg} on ${bg} is at least 4.5:1`, () => {
          expect(ratio(token(block, fg), token(block, bg))).toBeGreaterThanOrEqual(4.5);
        });
      }
    }
    it(`${theme}: accent text on the accent wash is at least 4.5:1`, () => {
      expect(ratio(token(block, "accent-fg"), token(block, "accent-wash"))).toBeGreaterThanOrEqual(4.5);
    });
    it(`${theme}: ink-3, ink-4 and ink-5 stay three distinct levels`, () => {
      const [a, b, c] = ["ink-3", "ink-4", "ink-5"].map((n) => lum(token(block, n)));
      expect(new Set([a, b, c]).size).toBe(3);
    });
  }
});
