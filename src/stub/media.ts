/**
 * Generated media for the stub: a 3 s moving test video with a frame counter (no audio track), a picture and a silent
 * sound. Made in the page (canvas + MediaRecorder, WebAudio-free WAV bytes), cached in the driver's own IndexedDB so a
 * reload is instant. Nothing is read from disk, nothing makes a sound.
 */
/** 3 s by default; `?vsec=30` (kept in sessionStorage) makes a longer clip for walking trims, loops and speeds (the first start records it in real time). */
export const VIDEO_SECONDS = (() => {
  try {
    const q = Number(new URLSearchParams(location.search).get("vsec"));
    if (q >= 1 && q <= 120) sessionStorage.setItem("ls-vsec", String(Math.round(q)));
    const k = Number(sessionStorage.getItem("ls-vsec"));
    return k >= 1 && k <= 120 ? Math.round(k) : 3;
  } catch {
    return 3;
  }
})();
export const VIDEO_W = 640;
export const VIDEO_H = 360;

const urls: { video: string; picture: string; sound: string } = { video: "", picture: "", sound: "" };

/** Pretend file `path`: its generated stand-in, by extension. */
export function assetFor(path: string): string {
  // A file whose name says it won't play ("broken", "corrupt", "unplayable") gets bytes no decoder takes, so the
  // viewer's error card can be seen in the stub (trial 4 slice A: every path played, the card never showed).
  if (/broken|corrupt|unplayable/i.test(path.split(/[\\/]/).pop() || "")) return "data:video/mp4;base64,AAAAAAAAAAA=";
  if (/\.(png|jpe?g|gif|webp|bmp|avif)$/i.test(path)) return urls.picture;
  if (/\.(mp3|m4a|aac|wav|flac|ogg|oga|opus)$/i.test(path)) return urls.sound;
  if (/\.(mp4|mkv|webm|mov|avi|m4v)$/i.test(path)) return urls.video;
  return "";
}

function wav(seconds: number): Blob {
  const rate = 8000;
  const n = rate * seconds;
  const b = new DataView(new ArrayBuffer(44 + n * 2));
  const s = (o: number, t: string) => [...t].forEach((c, i) => b.setUint8(o + i, c.charCodeAt(0)));
  s(0, "RIFF");
  b.setUint32(4, 36 + n * 2, true);
  s(8, "WAVEfmt ");
  b.setUint32(16, 16, true);
  b.setUint16(20, 1, true);
  b.setUint16(22, 1, true);
  b.setUint32(24, rate, true);
  b.setUint32(28, rate * 2, true);
  b.setUint16(32, 2, true);
  b.setUint16(34, 16, true);
  s(36, "data");
  b.setUint32(40, n * 2, true);
  return new Blob([b.buffer], { type: "audio/wav" }); // all zeros: true silence
}

function picture(): Promise<Blob> {
  const c = document.createElement("canvas");
  c.width = 640;
  c.height = 400;
  const g = c.getContext("2d")!;
  const grad = g.createLinearGradient(0, 0, 640, 400);
  grad.addColorStop(0, "#2b6cb0");
  grad.addColorStop(1, "#d69e2e");
  g.fillStyle = grad;
  g.fillRect(0, 0, 640, 400);
  g.fillStyle = "#fff";
  g.font = "bold 48px sans-serif";
  g.fillText("STUB PICTURE", 150, 215);
  return new Promise((r) => c.toBlob((b) => r(b!), "image/png"));
}

/** Writes a Duration into a MediaRecorder WebM (it has none, so `video.duration` would be Infinity). */
function withDuration(buf: Uint8Array, seconds: number): Uint8Array {
  // Info element id 0x1549A966, then its size (a vint); the timecode scale is the default 1 ms, so the duration is in ms.
  for (let i = 0; i < Math.min(buf.length - 8, 512); i++) {
    if (buf[i] !== 0x15 || buf[i + 1] !== 0x49 || buf[i + 2] !== 0xa9 || buf[i + 3] !== 0x66) continue;
    const first = buf[i + 4];
    let len = 1;
    while (len <= 8 && !(first & (0x80 >> (len - 1)))) len++;
    let size = first & (0xff >> len);
    for (let k = 1; k < len; k++) size = size * 256 + buf[i + 4 + k];
    const dur = new Uint8Array(11);
    dur.set([0x44, 0x89, 0x88]);
    new DataView(dur.buffer).setFloat64(3, seconds * 1000);
    const newSize = size + dur.length;
    if (newSize >= 2 ** (7 * len) - 1) return buf;
    const out = new Uint8Array(buf.length + dur.length);
    out.set(buf.subarray(0, i + 4));
    for (let k = len - 1, v = newSize; k >= 0; k--, v = Math.floor(v / 256)) out[i + 4 + k] = v & 0xff;
    out[i + 4] |= 0x80 >> (len - 1);
    const bodyStart = i + 4 + len;
    out.set(buf.subarray(bodyStart, bodyStart + size), bodyStart);
    out.set(dur, bodyStart + size);
    out.set(buf.subarray(bodyStart + size), bodyStart + size + dur.length);
    return out;
  }
  return buf;
}

function record(): Promise<Blob> {
  const c = document.createElement("canvas");
  c.width = VIDEO_W;
  c.height = VIDEO_H;
  const g = c.getContext("2d")!;
  const t0 = performance.now();
  const draw = () => {
    const t = (performance.now() - t0) / 1000;
    g.fillStyle = "#101826";
    g.fillRect(0, 0, VIDEO_W, VIDEO_H);
    g.fillStyle = "#38bdf8";
    g.beginPath();
    g.arc(60 + (t / VIDEO_SECONDS) * (VIDEO_W - 120), 180 + Math.sin(t * 4) * 90, 36, 0, 7);
    g.fill();
    g.fillStyle = "#fff";
    g.font = "bold 44px monospace";
    g.fillText(t.toFixed(2) + " s", 24, 60);
  };
  draw();
  const stream = c.captureStream(30);
  const rec = new MediaRecorder(stream, { mimeType: "video/webm;codecs=vp8", videoBitsPerSecond: 600_000 });
  const parts: Blob[] = [];
  rec.ondataavailable = (e) => e.data.size && parts.push(e.data);
  const timer = setInterval(draw, 33);
  return new Promise((resolve) => {
    rec.onstop = async () => {
      clearInterval(timer);
      const raw = new Uint8Array(await new Blob(parts).arrayBuffer());
      resolve(new Blob([withDuration(raw, VIDEO_SECONDS) as BlobPart], { type: "video/webm" }));
    };
    rec.start(200);
    setTimeout(() => rec.stop(), VIDEO_SECONDS * 1000);
  });
}

const idb = (): Promise<IDBDatabase> =>
  new Promise((res, rej) => {
    const r = indexedDB.open("ls-stub", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("m");
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });

/** The recording, made again (up to 3 times) when the first one comes out empty: the first session's clip must play. */
async function recordNonEmpty(): Promise<Blob> {
  let b = await record();
  for (let i = 0; i < 2 && b.size <= 1024; i++) b = await record();
  return b;
}

async function cachedVideo(): Promise<Blob> {
  try {
    const db = await idb();
    const got = await new Promise<Blob | undefined>((res) => {
      const q = db.transaction("m").objectStore("m").get(`video-v1-${VIDEO_SECONDS}`);
      q.onsuccess = () => res(q.result as Blob | undefined);
      q.onerror = () => res(undefined);
    });
    if (got && got.size > 1024) return got; // an empty blob cached by a first session is made again (T34)
    const made = await recordNonEmpty();
    if (made.size > 1024) db.transaction("m", "readwrite").objectStore("m").put(made, `video-v1-${VIDEO_SECONDS}`);
    return made;
  } catch {
    return recordNonEmpty();
  }
}

/** Makes the three stand-ins (the first start of a session takes about 3 s for the video; later loads are instant). */
export async function makeMedia(): Promise<void> {
  urls.picture = URL.createObjectURL(await picture());
  urls.sound = URL.createObjectURL(wav(4));
  urls.video = URL.createObjectURL(await cachedVideo());
}
