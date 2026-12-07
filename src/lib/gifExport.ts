/**
 * Makes a GIF of a range of a video: seeks a hidden <video>, draws each frame
 * smaller on a canvas, and hands it to the encoder (lib/gif.ts). Runs in the
 * page, so nothing is added to the exe; the result is saved by the app
 * (`save_gif`). Fits a size limit by stepping the width and rate down once or
 * twice when the real file comes out over (the plan is only an estimate).
 */
import { MB } from "./format";
import { GifBuilder, toBase64 } from "./gif";
import { type GifSpec, planGif, stepDown } from "./gifPlan";

export interface GifRequest {
  url: string;
  start: number;
  /** Seconds of video to use. */
  seconds: number;
  srcW: number;
  srcH: number;
  width: number;
  fps: number;
  /** The result must be at most this many bytes (0 = no limit). */
  maxBytes: number;
}

export interface GifResult {
  bytes: Uint8Array;
  base64: string;
  width: number;
  height: number;
  fps: number;
  frames: number;
  /** How many times the settings were stepped down to fit. */
  steps: number;
  /** Still over `maxBytes` at the smallest settings. */
  over: boolean;
}

export class GifStopped extends Error {
  constructor() {
    super("Stopped");
  }
}

export interface GifCtl {
  /** 0..1 over all attempts' work (it restarts if a step-down is needed). */
  progress?: (p: number, note?: string) => void;
  readonly stopped: () => boolean;
}

function openVideo(url: string): Promise<HTMLVideoElement> {
  return new Promise((res, rej) => {
    const v = document.createElement("video");
    v.muted = true;
    v.preload = "auto";
    v.playsInline = true;
    v.crossOrigin = "anonymous";
    const fail = () => rej(new Error("Could not open the video to make a GIF."));
    v.onerror = fail;
    v.onloadeddata = () => res(v);
    v.src = url;
  });
}

function seek(v: HTMLVideoElement, t: number): Promise<void> {
  return new Promise((res, rej) => {
    const done = () => {
      v.removeEventListener("seeked", done);
      v.removeEventListener("error", bad);
      res();
    };
    const bad = () => {
      v.removeEventListener("seeked", done);
      v.removeEventListener("error", bad);
      rej(new Error("The video stopped answering while the GIF was made."));
    };
    v.addEventListener("seeked", done);
    v.addEventListener("error", bad);
    v.currentTime = t;
  });
}

async function once(v: HTMLVideoElement, req: GifRequest, spec: GifSpec, ctl: GifCtl, base: number, span: number): Promise<{ builder: GifBuilder; plan: ReturnType<typeof planGif> }> {
  const plan = planGif(spec);
  if (plan.problem) throw new Error(plan.problem);
  const cv = document.createElement("canvas");
  cv.width = plan.width;
  cv.height = plan.height;
  const g = cv.getContext("2d", { willReadFrequently: true });
  if (!g) throw new Error("This window cannot draw frames.");
  const b = new GifBuilder(plan.width, plan.height);
  const dur = Number.isFinite(v.duration) ? v.duration : req.start + req.seconds;
  for (let i = 0; i < plan.frames; i++) {
    if (ctl.stopped()) throw new GifStopped();
    // Half a frame in, so a seek never lands before the part starts.
    const t = Math.min(Math.max(0, dur - 0.04), req.start + i / plan.fps + 0.5 / plan.fps / 2);
    await seek(v, t);
    g.drawImage(v, 0, 0, plan.width, plan.height);
    b.add(g.getImageData(0, 0, plan.width, plan.height).data, i / plan.fps);
    ctl.progress?.(base + (span * (i + 1)) / plan.frames, `Frame ${i + 1} of ${plan.frames}`);
  }
  return { builder: b, plan };
}

export async function makeGif(req: GifRequest, ctl: GifCtl): Promise<GifResult> {
  const v = await openVideo(req.url);
  try {
    let spec: GifSpec = { seconds: req.seconds, srcW: req.srcW, srcH: req.srcH, width: req.width, fps: req.fps };
    let steps = 0;
    for (;;) {
      const { builder, plan } = await once(v, req, spec, ctl, Math.min(0.9, steps * 0.3), steps === 0 ? 0.85 : 0.3);
      ctl.progress?.(Math.min(0.95, steps * 0.3 + 0.9), "Packing the colours");
      await new Promise((r) => setTimeout(r, 0));
      const bytes = builder.finish(plan.frames / plan.fps);
      const over = req.maxBytes > 0 && bytes.length > req.maxBytes;
      const next = over ? stepDown(spec) : null;
      if (next && steps < 3) {
        // Over the limit: the next smaller width (or rate), measured from the real size so a big miss skips a step.
        const k = Math.sqrt(req.maxBytes / bytes.length);
        let s = next;
        while (k < 0.7 && s.width > next.width * k && stepDown(s)) s = stepDown(s) as GifSpec;
        spec = s;
        steps++;
        ctl.progress?.(0.05, `${(bytes.length / MB).toFixed(1)} MB is over the limit: trying ${spec.width} px`);
        continue;
      }
      return { bytes, base64: toBase64(bytes), width: plan.width, height: plan.height, fps: plan.fps, frames: plan.frames, steps, over };
    }
  } finally {
    v.removeAttribute("src");
    v.load();
  }
}
