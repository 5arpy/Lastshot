import { describe, expect, it } from "vitest";
import { NO_CHIPS, chipCount, chipsOn, chipsText, clipPasses, dateFrom, gamesOf, lengthOk, readChips, tagsOf } from "./clipFilters";
import type { ClipMetadata } from "./types";

const now = new Date(2026, 11, 1, 15, 0, 0).getTime();
const clip = (o: Partial<ClipMetadata>): ClipMetadata => ({ id: "x", path: "C:/a.mp4", file_name: "a.mp4", title: "", duration_seconds: 20, size_bytes: 1, created_unix_ms: now - 3600_000, width: 1, height: 1, fps: 60, has_audio: true, game: "CS2", thumbnail: null, favorite: false, tags: [], ...o });

describe("clip filter chips", () => {
  it("combine with AND", () => {
    const f = { ...NO_CHIPS, starred: true, game: "cs2" };
    expect(clipPasses(clip({ favorite: true }), f, now)).toBe(true);
    expect(clipPasses(clip({ favorite: false }), f, now)).toBe(false);
    expect(clipPasses(clip({ favorite: true, game: "Valorant" }), f, now)).toBe(false);
  });
  it("date and length", () => {
    expect(dateFrom("today", now)).toBe(new Date(2026, 11, 1).getTime());
    expect(clipPasses(clip({ created_unix_ms: now - 2 * 86_400_000 }), { ...NO_CHIPS, date: "today" }, now)).toBe(false);
    expect(clipPasses(clip({ created_unix_ms: now - 2 * 86_400_000 }), { ...NO_CHIPS, date: "week" }, now)).toBe(true);
    expect(lengthOk(14.9, "short")).toBe(true);
    expect(lengthOk(15, "short")).toBe(false);
    expect(lengthOk(60, "mid")).toBe(true);
    expect(lengthOk(61, "long")).toBe(true);
  });
  it("tags are case-insensitive; lists are ranked", () => {
    expect(clipPasses(clip({ tags: ["Ace"] }), { ...NO_CHIPS, tag: "ace" }, now)).toBe(true);
    const cs = [clip({ game: "A", tags: ["x"] }), clip({ game: "B", tags: ["x", "y"] }), clip({ game: "B" })];
    expect(gamesOf(cs)).toEqual([{ game: "B", count: 2 }, { game: "A", count: 1 }]);
    expect(tagsOf(cs)[0]).toEqual({ tag: "x", count: 2 });
  });
  it("reads saved values safely and describes itself", () => {
    expect(readChips({ date: "nope", starred: 1, game: 5 })).toEqual(NO_CHIPS);
    expect(chipsOn(NO_CHIPS)).toBe(false);
    const f = { ...NO_CHIPS, starred: true, game: "CS2", length: "short" as const };
    expect(chipCount(f)).toBe(3);
    expect(chipsText(f)).toBe("starred, from CS2, under 15 s");
  });
});

import { groupOf, groupSort, type Entry } from "./explorer";
describe("group by game", () => {
  it("gathers clips under their game, folders first, no-game last", () => {
    const e = (g: string | null, name: string): Entry => ({ kind: "clip", clip: clip({ game: g, file_name: name, path: `C:/x/${name}` }) } as Entry);
    const list = groupSort([e(null, "n.mp4"), e("Valorant", "v.mp4"), e("CS2", "c.mp4"), e("Valorant", "v2.mp4")], "game");
    expect(list.map((x) => (x.kind === "clip" ? x.clip.file_name : ""))).toEqual(["c.mp4", "v.mp4", "v2.mp4", "n.mp4"]);
    expect(groupOf(e("CS2", "c.mp4"), "game").label.toLowerCase()).toContain("cs2");
  });
});

describe("not shared yet", () => {
  it("hides clips the share log knows", () => {
    const f = { ...NO_CHIPS, unshared: true };
    expect(clipPasses(clip({ path: "C:/a.mp4" }), f, now, (p) => p === "C:/a.mp4")).toBe(false);
    expect(clipPasses(clip({ path: "C:/b.mp4" }), f, now, (p) => p === "C:/a.mp4")).toBe(true);
    expect(chipsText(f)).toBe("not shared yet");
  });
});
