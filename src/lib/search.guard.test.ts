/**
 * Guard: every search box finds files the same way (the card progress/cards/library-search.md).
 *
 * 1. The one name test (`matchName`) answers the seven queries a user types into any box.
 * 2. Every box in the inventory goes through the shared query (`matchName`, `entryMatches`,
 *    `nameMatches`, `searchClips`, `diskQuery`...). A box with its own `toLowerCase().includes(q)` fails here.
 *    A member not yet moved is named in EXCEPTIONS with the reason: never a silent skip.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { matchName } from "./explorer";
import { diskQuery } from "./fileSearch";

interface Member {
  id: string;
  file: string;
  /** What proves the box uses the shared query (any one of these words in its file). */
  shared: RegExp;
  /** A box still on its own matcher: why (listed in the handoff). Empty = must be on the shared query. */
  exception?: string;
}

const SHARED = /\b(matchName|entryMatches|nameMatches|searchClips|parseQuery|diskQuery|rustQuery|searchStream)\b/;

export const MEMBERS: Member[] = [
  { id: "files-search", file: "src/components/ClipsExplorer.tsx", shared: SHARED },
  { id: "files-path-bar", file: "src/components/ExplorerAddress.tsx", shared: /\b(matchName|searchStream|find)\b/ },
  { id: "address-bar", file: "src/App.tsx", shared: /\b(matchClip|diskQuery|searchStream)\b/ },
  { id: "hub", file: "src/components/SnipHub.tsx", shared: /\b(matchClip|entryMatches)\b/ },
  { id: "playlist", file: "src/viewer/PlaylistPanel.tsx", shared: /\bmatchName\b/, exception: "the playlist box is not built yet: Filter | Find, Shift+Enter Play all found" },
  { id: "notes-clip-picker", file: "src/notes/pickers.tsx", shared: /\b(matchClip|matchName)\b/ },
  { id: "notes-folder-cards", file: "src/notes/cards.tsx", shared: /\bmatchDiskEntry\b/ },
  { id: "editor-media-bin", file: "src/editor/MediaBin.tsx", shared: /\bmatchClip\b/ },
  { id: "editor-projects", file: "src/editor/EditorView.tsx", shared: /\bmatchName\b/ },
];

const names = ["Song One.mp3", "mix.WAV", "notes.mp3.txt", "lastshot clip.mp4", "documents"];
const found = (q: string, dir = false) => names.filter((n) => matchName(q, n, dir && n === "documents"));

describe("the shared query: 7 queries", () => {
  it(".mp3, *.mp3, ext:mp3 give only mp3 files (not notes.mp3.txt)", () => {
    for (const q of [".mp3", "*.mp3", "ext:mp3", "type:mp3", ".MP3"]) expect(found(q), q).toEqual(["Song One.mp3"]);
  });
  it("several types are OR", () => {
    expect(found(".mp3 .wav")).toEqual(["Song One.mp3", "mix.WAV"]);
    expect(found("ext:mp3;wav")).toEqual(["Song One.mp3", "mix.WAV"]);
  });
  it("a partial name; a type plus a word", () => {
    expect(found("lastsh")).toEqual(["lastshot clip.mp4"]);
    expect(found(".mp3 song")).toEqual(["Song One.mp3"]);
  });
  it("empty matches everything; no match matches nothing", () => {
    expect(found("")).toEqual(names);
    expect(found("   ")).toEqual(names);
    expect(found("zzzz")).toEqual([]);
    expect(found("-clip").length).toBe(names.length - 1);
  });
  it("the type words reach the disk search as one OR list", () => {
    expect(diskQuery(".mp3 .wav song")).toBe(".mp3 .wav song");
    expect(diskQuery("*.mp3")).toBe("*.mp3");
    expect(diskQuery("ext:mp3;wav")).toBe("ext:mp3;wav");
  });
});

describe("every search box is on the shared query", () => {
  for (const m of MEMBERS) {
    const src = readFileSync(m.file, "utf8");
    if (m.exception) {
      it.skip(`${m.id}: NOT MOVED YET (${m.exception})`, () => {});
      continue;
    }
    it(`${m.id} uses the shared query`, () => expect(m.shared.test(src), m.file).toBe(true));
    it(`${m.id} has no matcher of its own`, () => {
      // `toLowerCase().includes(q | query | t | x | leaf | startQ...)` is a box matching on its own.
      const own = src.split("\n").filter((l) => /toLowerCase\(\)\.includes\((q|query|t|x|startQ[^)]*)\)/.test(l) && !/\/\/ search-guard-ok/.test(l));
      expect(own, `${m.file}: use matchName from lib/explorer`).toEqual([]);
    });
  }
});

describe("one clip against a typed query (matchClip: hub, pickers, media bin, library)", () => {
  const clip = { path: "C:\Clips\ace.mp4", file_name: "ace.mp4", title: "Ace round", game: "Valorant", tags: ["ace"], size_bytes: 30 * 1024 * 1024, created_unix_ms: Date.now(), duration_seconds: 90, height: 1080 } as never;
  it("words, types, sizes and clip terms all reach a clip", async () => {
    const { matchClip } = await import("./explorer");
    for (const q of ["", "ace", ".mp4", "valorant", ">20mb", "game:valorant", "tag:ace", "duration:>1min", "ace -zzz"]) expect(matchClip(q, clip), q).toBe(true);
    for (const q of [".mp3", "<1mb", "-ace", "game:cs2"]) expect(matchClip(q, clip), q).toBe(false);
  });
});
