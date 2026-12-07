import { describe, expect, it } from "vitest";
import type { FileMediaInfo, FileTrack } from "../lib/types";
import { cycle, fitState, freshState, picksOfState, plan, sayState, soloOf, stateOfPicks, sumWaves, toggle, trackSet } from "./soundTracks";

const aac = (index: number, name: string, def = false, remux: number | null = index): FileTrack => ({ kind: "audio", index, codec: "AAC", language: "", name, default: def, width: 0, height: 0, fps: 0, channels: 2, sampleRate: 48000, remuxIndex: remux });
const info = (...a: FileTrack[]): FileMediaInfo => ({ container: "mp4", duration: 30, tracks: [{ ...aac(0, ""), kind: "video", remuxIndex: null }, ...a], chapters: [] });

const clip = info(aac(0, "Mix", true), aac(1, "Valorant"), aac(2, "Discord"), aac(3, "Mic"));
const obs = info(aac(0, "", true), aac(1, ""), aac(2, ""));

describe("a clip's sound tracks as a mixer", () => {
  it("lists nothing for one sound track", () => {
    expect(trackSet(info(aac(0, "")))).toMatchObject({ rows: [] });
    expect(trackSet(null).rows).toEqual([]);
  });

  it("a Lastshot clip: the parts are the rows, all on is the mix as recorded", () => {
    const s = trackSet(clip);
    expect(s.mixFirst).toBe(true);
    expect(s.rows.map((r) => r.name)).toEqual(["Valorant", "Discord", "Mic"]);
    expect(s.rows.map((r) => r.n)).toEqual([2, 3, 4]);
    expect(plan(s, freshState(s))).toEqual({ own: true, play: [] });
    expect(sayState(s, freshState(s))).toBe("Sound: the mix (every track)");
  });

  it("muting Discord plays the game and the mic from their copies", () => {
    const s = trackSet(clip);
    const st = toggle(s, freshState(s), 1);
    expect(plan(s, st)).toEqual({ own: false, play: [{ row: 0, pick: 1, gain: 1 }, { row: 2, pick: 3, gain: 1 }] });
    expect(sayState(s, st)).toBe("Sound: without Discord");
    // On again: the mix plays again (nothing beside the video).
    expect(plan(s, toggle(s, st, 1)).own).toBe(true);
  });

  it("solo plays one track; a click on another row ends the solo with both on", () => {
    const s = trackSet(clip);
    const solo = soloOf(freshState(s), 2);
    expect(plan(s, solo).play).toEqual([{ row: 2, pick: 3, gain: 1 }]);
    expect(sayState(s, solo)).toBe("Sound: Mic alone");
    const both = toggle(s, solo, 0);
    expect(both.solo).toBeNull();
    expect(both.on).toEqual([true, false, true]);
    expect(soloOf(solo, 2).solo).toBeNull();
  });

  it("a volume other than 100 % plays the copies; 0 % is not heard", () => {
    const s = trackSet(clip);
    const st = { ...freshState(s), vol: [1, 0.5, 0] };
    expect(plan(s, st).play).toEqual([{ row: 0, pick: 1, gain: 1 }, { row: 1, pick: 2, gain: 0.5 }]);
  });

  it("the next-track key: each alone in turn, then the mix", () => {
    const s = trackSet(clip);
    let st = freshState(s);
    const said: string[] = [];
    for (let i = 0; i < 4; i++) {
      st = cycle(s, st);
      said.push(sayState(s, st));
    }
    expect(said).toEqual(["Sound: Valorant alone", "Sound: Discord alone", "Sound: Mic alone", "Sound: the mix (every track)"]);
  });

  it("any other file: every track is a row and only the one it plays is on", () => {
    const s = trackSet(obs);
    expect(s.mixFirst).toBe(false);
    expect(s.rows.map((r) => r.name)).toEqual(["Track 1", "Track 2", "Track 3"]);
    expect(s.initial).toEqual([true, false, false]);
    expect(plan(s, freshState(s)).own).toBe(true);
    const two = toggle(s, freshState(s), 1);
    expect(plan(s, two).play.map((p) => p.pick)).toEqual([0, 1]);
    expect(sayState(s, two)).toBe("Sound: Track 1 and Track 2");
  });

  it("a track it cannot copy is listed but never played", () => {
    const s = trackSet(info(aac(0, "", true), { ...aac(1, "Commentary"), codec: "AC-3", remuxIndex: null }));
    expect(s.rows[1].pick).toBeNull();
    expect(plan(s, toggle(s, freshState(s), 1)).play.map((p) => p.pick)).toEqual([0]);
  });

  it("an editor clip stores the heard tracks by their place in the file, and reads them back", () => {
    const s = trackSet(clip);
    expect(picksOfState(s, freshState(s))).toBeUndefined();
    const noDiscord = toggle(s, freshState(s), 1);
    const picks = picksOfState(s, noDiscord)!;
    // Valorant is the file's 2nd sound track (n 1), the mic its 4th (n 3).
    expect(picks).toEqual([{ n: 1, pick: 1, vol: 1 }, { n: 3, pick: 3, vol: 1 }]);
    expect(stateOfPicks(s, picks)).toEqual(noDiscord);
    expect(stateOfPicks(s, undefined)).toEqual(freshState(s));
    // Every track off is an empty list (silent), not the mix.
    expect(picksOfState(s, { on: [false, false, false], solo: null, vol: [1, 1, 1] })).toEqual([]);
    const o = trackSet(obs);
    expect(picksOfState(o, toggle(o, freshState(o), 2))).toEqual([{ n: 0, pick: 0, vol: 1 }, { n: 2, pick: 2, vol: 1 }]);
  });

  it("a remembered state is used only when it fits the file", () => {
    const s = trackSet(clip);
    expect(fitState(s, { on: [true, false, true], solo: null, vol: [1, 1, 1] }).on).toEqual([true, false, true]);
    expect(fitState(s, { on: [true], solo: null, vol: [1] })).toEqual(freshState(s));
    expect(fitState(s, { on: [true, true, true], solo: 9, vol: [1, 5, -1] })).toEqual({ on: [true, true, true], solo: null, vol: [1, 2, 0] });
  });
});

describe("the wave of the heard tracks", () => {
  const w = (d: number[], rate = 10) => ({ rate, data: Uint8Array.from(d), rms: Uint8Array.from(d.map((x) => Math.round(x * 0.5))) });
  const game = w([0, 100, 0, 0]);
  const voice = w([200, 0, 0, 200]);
  const mix = w([200, 100, 0, 200]);
  it("is the picked tracks only: a loud voice chat turned off leaves the game's shot", () => {
    const out = sumWaves([{ p: game, vol: 1 }], mix);
    expect(Array.from(out.data)).toEqual([0, 100, 0, 0]);
    // On the mix's scale, so the lane is visibly quieter than the full sound.
    expect(out.shape).toBeDefined();
  });
  it("adds peaks at their levels and clips at the top", () => {
    expect(Array.from(sumWaves([{ p: game, vol: 0.5 }, { p: voice, vol: 1 }]).data)).toEqual([200, 50, 0, 200]);
    expect(Array.from(sumWaves([{ p: voice, vol: 2 }]).data)).toEqual([255, 0, 0, 255]);
  });
  it("adds loudness as power, skips tracks at 0 and lines up other bucket rates", () => {
    const out = sumWaves([{ p: game, vol: 1 }, { p: voice, vol: 0 }]);
    expect(Array.from(out.rms!)).toEqual([0, 50, 0, 0]);
    const slow = sumWaves([{ p: game, vol: 1 }, { p: w([10, 20], 5), vol: 1 }]);
    expect(Array.from(slow.data)).toEqual([10, 110, 20, 20]);
  });
  it("is silent with nothing picked", () => {
    expect(sumWaves([], mix).data.length).toBe(0);
  });
});
