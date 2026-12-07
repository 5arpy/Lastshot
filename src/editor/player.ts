import { scrubIdle, scrubSeek } from "../lib/scrub";
/**
 * Preview playback: a clock, a small pool of <video>/<audio> elements (one
 * per item under or just ahead of the playhead, so cuts do not stall), and
 * a Web Audio graph per element for volume above 100 %, fades, pan and EQ.
 *
 * The clock is the master; a playing video only nudges it (so picture and
 * sound stay together without drifting). Time listeners are called every
 * frame without React re-rendering the editor.
 *
 * A clip set to play only some of its sound tracks (without its Discord) plays each chosen
 * track from its own copy (the track alone, made once in the temp folder) beside its element,
 * through the same gain, EQ and pan, while the element's own sound is closed; until the copies
 * can play, the element's own sound is heard.
 */
import { end, rateOf } from "../timeline/model";
import { endRoom } from "../timeline/view";
import { type EdItem, type EdProject, type TrackPick, effectiveAudio, kindOf, pictureTracks, preroll } from "./project";
import { media } from "./media";
import { lastshot } from "../lib/bridge";

/** One sound track's copy playing beside an item's element. */
interface Copy {
  pick: number;
  el: HTMLAudioElement | null;
  src: MediaElementAudioSourceNode | null;
  g: GainNode | null;
  failed?: boolean;
}

interface Entry {
  el: HTMLVideoElement | HTMLAudioElement;
  path: string;
  item: EdItem;
  gain: GainNode | null;
  pan: StereoPannerNode | null;
  eq: BiquadFilterNode[];
  source: MediaElementAudioSourceNode | null;
  /** The element's own sound (closed while its chosen tracks play from copies). */
  own: GainNode | null;
  copies: Map<number, Copy>;
  lastUse: number;
}

const PRELOAD = 2.5;

export class Player {
  time = 0;
  playing = false;
  rate = 1;
  loop: { a: number; b: number } | null = null;
  private project: EdProject | null = null;
  private pool = new Map<string, Entry>();
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private raf = 0;
  private last = 0;
  private listeners = new Set<(t: number, playing: boolean) => void>();
  /** Called when a frame should be drawn (time moved or media arrived). */
  onFrame: (() => void) | null = null;
  onEnded: (() => void) | null = null;
  scrubAudio = false;

  constructor(
    private urlOf: (path: string) => string,
    private trackFile: (path: string, pick: number) => Promise<string> = (p, k) => lastshot.soundTrackFile(p, k),
  ) {}

  /** For the proof harness: each item's track copies, where they are and how loud (read only). */
  copiesNow(): { item: string; pick: number; t: number; paused: boolean; ready: number; gain: number | null; own: number | null; at: number }[] {
    const out = [];
    for (const [id, e] of this.pool) for (const c of e.copies.values()) out.push({ item: id, pick: c.pick, t: c.el?.currentTime ?? -1, paused: c.el?.paused ?? true, ready: c.el?.readyState ?? 0, gain: c.g?.gain.value ?? null, own: e.own?.gain.value ?? null, at: e.el.currentTime });
    return out;
  }

  subscribe(fn: (t: number, playing: boolean) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit() {
    for (const l of this.listeners) l(this.time, this.playing);
    this.onFrame?.();
  }

  setProject(p: EdProject) {
    this.project = p;
    this.sync(true);
  }

  length(): number {
    let e = 0;
    for (const i of this.project?.tl.items ?? []) if (!i.disabled) e = Math.max(e, end(i));
    return e;
  }

  /** Past the last clip is allowed (the room after the end shows black). */
  seek(t: number) {
    this.time = Math.max(0, Math.min(endRoom(this.length()), t));
    this.sync(true);
    this.emit();
  }

  /** A video under the playhead is still seeking to the frame asked for (a held step waits for it). */
  seeking(): boolean {
    for (const e of this.pool.values()) {
      const it = e.item;
      if (it.kind === "video" && this.time >= it.start - 0.05 && this.time < end(it) + 0.05 && (e.el.seeking || !scrubIdle(e.el))) return true;
    }
    return false;
  }

  play(rate = 1) {
    this.ensureAudio();
    void this.ctx?.resume();
    this.rate = rate;
    const len = this.length();
    if (len <= 0) return;
    if (rate > 0 && this.time >= len - 0.02) this.time = this.loop?.a ?? 0;
    if (this.loop && rate > 0 && (this.time < this.loop.a || this.time >= this.loop.b - 0.02)) this.time = this.loop.a;
    this.playing = true;
    this.last = performance.now();
    cancelAnimationFrame(this.raf);
    this.raf = requestAnimationFrame(this.tick);
    this.sync(true);
    this.emit();
  }

  pause() {
    this.playing = false;
    cancelAnimationFrame(this.raf);
    this.sync(true);
    this.emit();
  }

  toggle() {
    if (this.playing) this.pause();
    else this.play(1);
  }

  dispose() {
    cancelAnimationFrame(this.raf);
    for (const e of this.pool.values()) this.drop(e);
    this.pool.clear();
    void this.ctx?.close().catch(() => undefined);
    this.ctx = null;
  }

  /** The video element showing `item` now, if it has a frame ready. */
  videoOf(item: EdItem): HTMLVideoElement | null {
    const e = this.pool.get(item.id);
    if (!e || !(e.el instanceof HTMLVideoElement)) return null;
    return e.el.readyState >= 2 ? e.el : null;
  }

  private tick = () => {
    if (!this.playing) return;
    const now = performance.now();
    const dt = Math.min(0.25, (now - this.last) / 1000);
    this.last = now;
    let t = this.time + dt * this.rate;
    // A playing video nudges the clock (it is what the eye follows).
    if (this.rate === 1) {
      const lead = this.leader(t);
      const r = lead ? rateOf(lead.item) : 0;
      if (lead && r > 0) {
        const vt = lead.item.start + (lead.el.currentTime - lead.item.srcIn) / r;
        if (Math.abs(vt - t) < 0.12) t = t + (vt - t) * 0.2;
      }
    }
    const len = this.length();
    if (this.loop && this.rate > 0 && t >= this.loop.b) t = this.loop.a;
    if (t >= len || t < 0) {
      this.time = Math.max(0, Math.min(len, t));
      this.playing = false;
      this.sync(true);
      this.emit();
      this.onEnded?.();
      return;
    }
    this.time = t;
    this.sync(false);
    this.emit();
    this.raf = requestAnimationFrame(this.tick);
  };

  private leader(t: number): Entry | null {
    const p = this.project;
    if (!p) return null;
    const order = pictureTracks(p.tl).filter((tr) => !tr.hidden).map((tr) => tr.id);
    for (const trId of order) {
      for (const e of this.pool.values()) {
        const it = e.item;
        if (it.track === trId && it.kind === "video" && rateOf(it) > 0 && t >= it.start && t < end(it) && !e.el.paused && e.el.readyState >= 3) return e;
      }
    }
    return null;
  }

  private ensureAudio() {
    if (this.ctx) return;
    try {
      this.ctx = new AudioContext({ latencyHint: "playback" });
      this.master = this.ctx.createGain();
      this.master.connect(this.ctx.destination);
    } catch {
      this.ctx = null;
    }
  }

  private make(it: EdItem): Entry | null {
    if (!it.path) return null;
    const el = it.kind === "audio" ? new Audio() : document.createElement("video");
    el.crossOrigin = "anonymous";
    el.preload = "auto";
    if (el instanceof HTMLVideoElement) {
      el.playsInline = true;
      el.muted = false;
    }
    el.src = this.urlOf(it.path);
    el.addEventListener("loadeddata", () => this.onFrame?.());
    el.addEventListener("seeked", () => {
      this.onFrame?.();
      // Chromium can fire "seeked" before the new frame can be drawn (seen
      // with software decoding: the preview kept the old picture until the
      // next seek). Draw again once the frame is really there.
      if (el instanceof HTMLVideoElement && "requestVideoFrameCallback" in el) el.requestVideoFrameCallback(() => this.onFrame?.());
      window.setTimeout(() => this.onFrame?.(), 120);
    });
    const e: Entry = { el, path: it.path, item: it, gain: null, pan: null, eq: [], source: null, own: null, copies: new Map(), lastUse: performance.now() };
    this.wire(e);
    return e;
  }

  /** Routes the element's sound through gain → EQ → pan (Web Audio). */
  private wire(e: Entry) {
    this.ensureAudio();
    const ctx = this.ctx;
    if (!ctx || !this.master) return;
    try {
      e.source = ctx.createMediaElementSource(e.el);
      e.own = ctx.createGain();
      e.gain = ctx.createGain();
      const low = ctx.createBiquadFilter();
      low.type = "lowshelf";
      low.frequency.value = 200;
      const mid = ctx.createBiquadFilter();
      mid.type = "peaking";
      mid.frequency.value = 1000;
      mid.Q.value = 0.8;
      const high = ctx.createBiquadFilter();
      high.type = "highshelf";
      high.frequency.value = 5000;
      e.eq = [low, mid, high];
      e.pan = ctx.createStereoPanner();
      e.source.connect(e.own).connect(e.gain).connect(low).connect(mid).connect(high).connect(e.pan).connect(this.master);
    } catch {
      // Without Web Audio the element plays straight (volume up to 100 %).
      e.source = null;
    }
  }

  private drop(e: Entry) {
    try {
      e.el.pause();
      e.source?.disconnect();
      e.el.removeAttribute("src");
      e.el.load();
    } catch {
      /* already gone */
    }
    for (const c of e.copies.values()) this.dropCopy(c);
    e.copies.clear();
  }

  private dropCopy(c: Copy) {
    try {
      c.el?.pause();
      c.src?.disconnect();
      c.el?.removeAttribute("src");
      c.el?.load();
    } catch {
      /* already gone */
    }
  }

  /** Makes the copies `picks` need and sets who is heard: the element's own sound, or the copies. */
  private tracks(e: Entry, picks: TrackPick[] | undefined) {
    const ctx = this.ctx;
    if (picks && ctx && e.gain) {
      for (const p of picks) {
        if (e.copies.has(p.pick)) continue;
        const c: Copy = { pick: p.pick, el: null, src: null, g: null };
        e.copies.set(p.pick, c);
        this.trackFile(e.path, p.pick)
          .then((file) => {
            if (e.copies.get(p.pick) !== c || !e.gain || this.ctx !== ctx) return;
            const el = new Audio();
            el.crossOrigin = "anonymous";
            el.preload = "auto";
            el.src = this.urlOf(file);
            c.el = el;
            try {
              c.src = ctx.createMediaElementSource(el);
              c.g = ctx.createGain();
              c.g.gain.value = 0;
              c.src.connect(c.g).connect(e.gain);
            } catch {
              c.failed = true;
            }
            el.addEventListener("canplay", () => this.sync(false), { once: true });
          })
          .catch(() => {
            c.failed = true;
          });
      }
    }
    const ready = !!picks && picks.every((p) => {
      const c = e.copies.get(p.pick);
      return !!c?.el && !!c.g && !c.failed && c.el.readyState >= 2;
    });
    const ownOn = !picks || !ready;
    if (e.own) e.own.gain.value = ownOn ? 1 : 0;
    for (const c of e.copies.values()) {
      const p = picks?.find((x) => x.pick === c.pick);
      if (c.g) c.g.gain.value = ownOn || !p ? 0 : Math.max(0, Math.min(2, p.vol));
    }
  }

  /** The copies follow their element: playing beside it (in step), or paused at it. */
  private follow(e: Entry, playing: boolean) {
    const el = e.el;
    for (const c of e.copies.values()) {
      const a = c.el;
      if (!a || a.readyState < 1) continue;
      if (!playing || el.paused) {
        if (!a.paused) a.pause();
        if (Math.abs(a.currentTime - el.currentTime) > 0.02) a.currentTime = el.currentTime;
        continue;
      }
      if (Math.abs(a.playbackRate - el.playbackRate) > 0.001) a.playbackRate = el.playbackRate;
      a.preservesPitch = el.preservesPitch;
      a.muted = el.muted;
      if (a.paused) {
        a.currentTime = el.currentTime;
        void a.play().catch(() => undefined);
      } else if (Math.abs(a.currentTime - el.currentTime) > 0.04) {
        a.currentTime = el.currentTime;
      }
    }
  }

  /** Puts every element where the playhead says. `hard`: seek precisely. */
  sync(hard: boolean) {
    const p = this.project;
    if (!p) return;
    const t = this.time;
    const tl = p.tl;
    const wanted = new Map<string, EdItem>();
    for (const it of tl.items) {
      if (it.disabled || !it.path || (it.kind !== "video" && it.kind !== "audio")) continue;
      const k = kindOf(tl, it.track);
      const hiddenPic = (k === "video" || k === "spare") && tl.tracks.find((x) => x.id === it.track)?.hidden;
      const sounds = !!effectiveAudio(tl, it);
      if (hiddenPic && !sounds) continue;
      // A picture dissolving in plays a little before its start.
      const lead = it.kind === "video" ? preroll(it) : 0;
      const inside = t >= it.start - lead - 0.001 && t < end(it);
      const soon = this.playing && this.rate > 0 && it.start - lead > t && it.start - lead - t < PRELOAD;
      if (inside || soon) wanted.set(it.id, it);
    }
    const now = performance.now();
    for (const [id, it] of wanted) {
      let e = this.pool.get(id);
      if (e && e.path !== it.path) {
        this.drop(e);
        this.pool.delete(id);
        e = undefined;
      }
      if (!e) {
        const made = this.make(it);
        if (!made) continue;
        e = made;
        this.pool.set(id, e);
      }
      e.item = it;
      e.lastUse = now;
      const lead = it.kind === "video" ? preroll(it) : 0;
      const inside = t >= it.start - lead - 0.001 && t < end(it);
      // Clip speed: source seconds per timeline second (0 holds the first frame).
      const r = rateOf(it);
      // Before the start (a dissolve's lead-in) it holds the in-point, like the render: never footage the cut left out.
      const at = (x: number) => Math.max(0, it.srcIn + Math.max(0, x - it.start) * r);
      const want = at(t);
      const el = e.el;
      const fx = effectiveAudio(tl, it, media.normGain(it));
      // Sound level now (fades are drawn from the item's own edges; none before the start or on a held frame).
      let g = fx && r > 0 && t >= it.start ? fx.volume : 0;
      if (fx) {
        const off = t - it.start;
        if (fx.fadeIn > 0 && off < fx.fadeIn) g *= Math.max(0, off / fx.fadeIn);
        if (fx.fadeOut > 0 && it.duration - off < fx.fadeOut) g *= Math.max(0, (it.duration - off) / fx.fadeOut);
      }
      this.tracks(e, fx?.tracks);
      if (e.gain) {
        e.gain.gain.value = g;
        if (e.pan) e.pan.pan.value = fx?.pan ?? 0;
        const eq = fx?.eq ?? [0, 0, 0];
        e.eq.forEach((f, k) => (f.gain.value = eq[k]));
        el.volume = 1;
      } else {
        el.volume = Math.max(0, Math.min(1, g));
      }
      if (!inside) {
        // Ready the next piece at its first frame.
        if (!el.paused) el.pause();
        const first = at(it.start - lead);
        if (Math.abs(el.currentTime - first) > 0.05 && el.readyState >= 1) el.currentTime = first;
        this.follow(e, false);
        continue;
      }
      const forward = this.playing && this.rate > 0 && r > 0 && t >= it.start;
      if (forward) {
        const pr = Math.max(0.0625, Math.min(16, this.rate * r));
        if (Math.abs(el.playbackRate - pr) > 0.01) el.playbackRate = pr;
        // The pitch stays unless the clip is set to follow the speed.
        const keep = !fx?.pitch;
        if ((el as HTMLMediaElement & { preservesPitch?: boolean }).preservesPitch !== keep) (el as HTMLMediaElement & { preservesPitch?: boolean }).preservesPitch = keep;
        el.muted = pr > 4;
        if (el.paused) {
          el.currentTime = want;
          void el.play().catch(() => undefined);
        } else if (Math.abs(el.currentTime - want) > 0.3 * Math.max(1, pr)) {
          el.currentTime = want;
        }
      } else {
        if (!el.paused) el.pause();
        el.muted = false;
        const tol = hard ? 1 / 240 : 1 / 60;
        if (Math.abs(el.currentTime - want) > tol && el.readyState >= 1) scrubSeek(el, want);
      }
      this.follow(e, forward);
    }
    // Let go of elements nobody needs; keep a few spare for scrubbing back.
    const idle = [...this.pool.entries()].filter(([id]) => !wanted.has(id)).sort((a, b) => b[1].lastUse - a[1].lastUse);
    idle.forEach(([id, e], k) => {
      if (!e.el.paused) e.el.pause();
      for (const c of e.copies.values()) if (c.el && !c.el.paused) c.el.pause();
      if (k >= 4) {
        this.drop(e);
        this.pool.delete(id);
      }
    });
  }
}
