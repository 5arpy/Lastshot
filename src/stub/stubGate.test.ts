// The driver's backend stub must never ship: main.tsx may load it only in dev and only with ?stub.
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const src = join(__dirname, "..");

function walk(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) {
      if (p !== join(src, "stub")) walk(p, out);
    } else if (/\.(ts|tsx)$/.test(n) && !/\.test\./.test(n)) out.push(p);
  }
  return out;
}

describe("driver stub is dev-only", () => {
  it("main.tsx imports the stub only behind DEV and the stub parameter", () => {
    const main = readFileSync(join(src, "main.tsx"), "utf8");
    const lines = main.split("\n").filter((l) => l.includes("stub/install"));
    expect(lines.length).toBe(1);
    expect(lines[0]).toMatch(/import\.meta\.env\.DEV\s*&&\s*params\.has\("stub"\)\s*\)?\s*await import\(/);
    expect(main).not.toMatch(/^import .*stub/m);
  });
  it("nothing outside src/stub refers to the stub", () => {
    const hits = walk(src).filter((f) => !f.endsWith("main.tsx") && /from\s+["'][^"']*\/stub\/|import\(["'][^"']*\/stub\//.test(readFileSync(f, "utf8")));
    expect(hits).toEqual([]);
  });
});
