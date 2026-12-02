import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { lengthWords, savedDetail, savedTitle } from "./saveWords";

describe("the save notice's words", () => {
  it("say lengths like the card does", () => {
    expect(lengthWords(44.6)).toBe("45 s");
    expect(lengthWords(60)).toBe("1:00");
    expect(lengthWords(3725)).toBe("1:02:05");
    expect(lengthWords(8047)).toBe("2:14:07");
    expect(lengthWords(Number.NaN)).toBe("0 s");
  });

  it("name what was saved and how long it is, never how long the save took", () => {
    expect(savedTitle({ triggeredBy: "hotkey", seconds: 90 })).toBe("Clip saved · 1:30");
    expect(savedTitle({ triggeredBy: "recording", seconds: 724 })).toBe("Recording saved · 12:04");
    expect(savedTitle({ triggeredBy: "hotkey", length: "the last 30 s", seconds: 30.2 })).toBe("Saved the last 30 s · 30 s");
    expect(savedTitle({ triggeredBy: "autosave", seconds: 90 })).toBe("Saved as the game closed · 1:30");
    expect(savedTitle({ triggeredBy: "editor", seconds: 12 })).toBe("Exported · 12 s");
    expect(savedTitle({ triggeredBy: "hotkey", seconds: 30, warning: "No sound.", soundBadge: "No mic" })).toBe("Clip saved: no mic");
    expect(savedDetail({ game: "Valorant", fileName: "a.mp4", size: "12 MB" })).toBe("Valorant · a.mp4 · 12 MB");
    expect(savedDetail({ game: "Desktop", fileName: "a.mp4", size: "12 MB" })).toBe("a.mp4 · 12 MB");
  });
});

/** Every source file of the app (tests left out). */
function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (/\.(tsx?|json)$/.test(name) && !/\.test\.|Proof\.tsx$/.test(name)) out.push(p);
  }
  return out;
}

describe("no visible text says how long a save took (spec capture-saved-notice A13, A39)", () => {
  it("the main toast, the editor's chip and every other string have no 'saved in N ms'", () => {
    const root = fileURLToPath(new URL("..", import.meta.url));
    const hits: string[] = [];
    // "saved in 12.3 ms", "Clip saved in ${x.toFixed(1)} ms", "saved in {flushMs} ms".
    const timing = /saved\s+in\s+[^\n"'`<]{0,60}\bms\b/i;
    for (const f of sources(root)) {
      readFileSync(f, "utf8")
        .split("\n")
        .forEach((line, i) => {
          const code = line.trim();
          if (code.startsWith("//") || code.startsWith("*") || code.startsWith("/*")) return;
          if (timing.test(line)) hits.push(`${f.slice(root.length)}:${i + 1}: ${code}`);
        });
    }
    expect(hits).toEqual([]);
  });
});
