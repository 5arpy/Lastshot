/**
 * The one queue every clip picture goes through (Files grids, the gallery
 * grid, Home's strip, the hub's tiles). Decodes are background work: at most
 * `MAX_PARALLEL` at once (Rust caps again at the same number), asked once per
 * clip (a second ask joins the first), and a tile that scrolls away or
 * unmounts takes its ask back before it starts. Cached pictures come back at
 * once and never touch the queue.
 */
import { lastshot } from "./bridge";
import { cacheThumbnail, getCachedThumbnail } from "./thumbCache";
import { coverOf } from "./covers";

export const MAX_PARALLEL = 2;

type Job = { path: string; at: number; subs: number; started: boolean; promise: Promise<string | null>; resolve: (t: string | null) => void; run: () => void };

let running = 0;
let waiting: Job[] = [];
const jobs = new Map<string, Job>();

function pump() {
  while (running < MAX_PARALLEL && waiting.length) waiting.shift()!.run();
}

function release(job: Job) {
  job.subs--;
  if (job.subs > 0 || job.started) return;
  // Nobody wants it any more and it has not started: it never decodes.
  waiting = waiting.filter((j) => j !== job);
  jobs.delete(job.path);
  job.resolve(null);
}

/** The picture of a clip (cached, joined or decoded in turn). `signal` takes the ask back. */
export function thumbFor(path: string, opts: { at?: number; signal?: AbortSignal } = {}): Promise<string | null> {
  const hit = getCachedThumbnail(path);
  if (hit) return Promise.resolve(hit);
  const { signal } = opts;
  if (signal?.aborted) return Promise.resolve(null);
  let job = jobs.get(path);
  if (!job) {
    let resolve!: (t: string | null) => void;
    const promise = new Promise<string | null>((r) => (resolve = r));
    const j: Job = {
      path,
      // The user's cover frame when there is one, else the caller's pick, else the first second.
      at: coverOf(path) ?? opts.at ?? 1,
      subs: 0,
      started: false,
      promise,
      resolve,
      run: () => {
        j.started = true;
        running++;
        lastshot
          .getClipThumbnail(j.path, j.at)
          .then((t) => {
            if (t) cacheThumbnail(j.path, t);
            j.resolve(t || null);
          })
          .catch(() => j.resolve(null))
          .finally(() => {
            running--;
            jobs.delete(j.path);
            pump();
          });
      },
    };
    jobs.set(path, j);
    waiting.push(j);
    job = j;
  }
  job.subs++;
  const mine = job;
  const out = new Promise<string | null>((res) => {
    let settled = false;
    mine.promise.then((t) => {
      settled = true;
      res(t);
    });
    signal?.addEventListener(
      "abort",
      () => {
        if (settled) return;
        settled = true;
        res(null);
        release(mine);
      },
      { once: true },
    );
  });
  pump();
  return out;
}

/** Tests only. */
export function _thumbQueueState() {
  return { running, waiting: waiting.length };
}
export function _resetThumbQueue() {
  running = 0;
  waiting = [];
  jobs.clear();
}
