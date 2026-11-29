// One confirm dialog and one Loading state for the whole app (EC5, SYS-23).
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import ConfirmDialog from "./ConfirmDialog";
import LoadState from "./LoadState";
import { confirmAsk, confirmStore } from "../lib/confirm";

const noop = () => undefined;

describe("confirmAsk", () => {
  it("resolves true on confirm and false on cancel, then clears", async () => {
    const p = confirmAsk({ title: "Pop out 12 pictures?", confirmLabel: "Pop out 12 pictures" });
    expect(confirmStore.get()?.confirmLabel).toBe("Pop out 12 pictures");
    confirmStore.answer(true);
    expect(await p).toBe(true);
    expect(confirmStore.get()).toBeNull();
    const q = confirmAsk({ title: "x", confirmLabel: "x" });
    confirmStore.answer(false);
    expect(await q).toBe(false);
  });
  it("a second question while one is open answers the first No (nothing hangs, nothing runs twice)", async () => {
    const first = confirmAsk({ title: "a", confirmLabel: "a" });
    const second = confirmAsk({ title: "b", confirmLabel: "b" });
    expect(await first).toBe(false);
    expect(confirmStore.get()?.title).toBe("b");
    confirmStore.answer(true);
    expect(await second).toBe(true);
  });
});

describe("ConfirmDialog", () => {
  it("has Cancel and a primary that names the act, an x, and the danger style on request", () => {
    const html = renderToStaticMarkup(h(ConfirmDialog, { title: "Reset every setting?", confirmLabel: "Reset all settings", danger: true, onConfirm: noop, onCancel: noop }));
    expect(html).toContain("Cancel");
    expect(html).toContain("Reset all settings");
    expect(html).toContain("bg-red-600");
    expect(html).toContain('aria-label="Close"');
    expect(html).toContain('role="dialog"');
    const plain = renderToStaticMarkup(h(ConfirmDialog, { title: "t", confirmLabel: "Go", onConfirm: noop, onCancel: noop }));
    expect(plain).not.toContain("bg-red-600");
  });
});

describe("LoadState", () => {
  it("shows a spinner and short words while loading", () => {
    const html = renderToStaticMarkup(h(LoadState, {}));
    expect(html).toContain("Loading…");
    expect(html).toContain('data-state="loading"');
    expect(html).not.toContain("Try again");
  });
  it("a failed load says so at once, with Try again", () => {
    const html = renderToStaticMarkup(h(LoadState, { failed: "Could not read your devices.", onRetry: noop }));
    expect(html).toContain("Could not read your devices.");
    expect(html).toContain("Try again");
    expect(html).toContain('data-state="failed"');
    expect(html).not.toContain("Loading…");
  });
});

function sources(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (/\.(ts|tsx)$/.test(n) && !/\.test\./.test(n)) out.push(p);
  }
  return out;
}

describe("no native confirm", () => {
  it("no source file calls window.confirm or a bare confirm(", () => {
    const bad = sources(join(__dirname, "..")).filter((f) => /(^|[^.\w])(window\.)?confirm\(/.test(readFileSync(f, "utf8")));
    expect(bad).toEqual([]);
  });
});
