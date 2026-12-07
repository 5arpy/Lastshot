/**
 * Stub: the app's other windows, opened in the driver by URL (progress/tools/ui.mjs `open popout|frames|hub|live|snip|draw`).
 * ?frame=<id> a pop-out; ?snip a snip over a demo picture (&hub: the full hub, &live: the live hub over a game);
 * ?present Draw on screen. Found with `goto` + `misses` (card app-keys-after-click T1).
 * LS_STUB_MARKER
 */
import { emit, on } from "./core";

const q = new URLSearchParams(location.search);
const W = () => Math.max(320, Math.round(window.innerWidth * window.devicePixelRatio));
const H = () => Math.max(200, Math.round(window.innerHeight * window.devicePixelRatio));

/** A plain 24-bit BMP (the snip's picture arrives as BMP bytes): a dark gradient with two "windows". */
function bmp(w: number, h: number): ArrayBuffer {
  const row = Math.ceil((w * 3) / 4) * 4;
  const buf = new ArrayBuffer(54 + row * h);
  const v = new DataView(buf);
  v.setUint16(0, 0x4d42, true);
  v.setUint32(2, buf.byteLength, true);
  v.setUint32(10, 54, true);
  v.setUint32(14, 40, true);
  v.setInt32(18, w, true);
  v.setInt32(22, h, true);
  v.setUint16(26, 1, true);
  v.setUint16(28, 24, true);
  const px = new Uint8Array(buf, 54);
  for (let y = 0; y < h; y++) {
    const top = h - 1 - y; // BMP rows go bottom-up
    for (let x = 0; x < w; x++) {
      const inWin = (x > w * 0.1 && x < w * 0.55 && top > h * 0.2 && top < h * 0.7) || (x > w * 0.6 && x < w * 0.9 && top > h * 0.3 && top < h * 0.7);
      const o = y * row + x * 3;
      px[o] = inWin ? 0x37 : 0x40 + ((x * 0x20) / w) | 0;
      px[o + 1] = inWin ? 0x2d : 0x23;
      px[o + 2] = inWin ? 0x2a : 0x1d + ((top * 0x1d) / h) | 0;
    }
  }
  return buf;
}

const live = q.has("live");
// A pop-out whose id starts with "live" (`open popout live1`) is a live view of a screen part: the stub answers its live_* commands and sends no pixels (the body stays dark; drawing, zoom and freeze work).
const liveFrame = (q.get("frame") || "").startsWith("live");
// A pop-out whose id starts with "video" (`open popout video1`) plays the stub clip (its sound menu, its output).
const videoFrame = (q.get("frame") || "").startsWith("video");
let drawMenu = false;
let drawState: Record<string, unknown> & { closeMenus: number } = { tool: "pen", mouse: false, color: "#ff4d4d", width: 4, canUndo: false, canRedo: false, count: 0, hidden: false, canRestore: false, board: "none", fade: 0, closeMenus: 0 };
on({
  // Pop-out (?frame=<id>): one picture frame.
  frame_list: () => [
    {
      id: q.get("frame") || "f1",
      kind: liveFrame ? "live" : videoFrame ? "video" : "image",
      src: liveFrame ? null : videoFrame ? "C:\\Users\\You\\Videos\\Lastshot\\cs2\\Clutch 1v3 on Mirage.mp4" : "C:\\Users\\You\\Pictures\\Holiday.png",
      title: liveFrame ? "Live: part of the screen" : videoFrame ? "Clutch 1v3 on Mirage.mp4" : "Holiday.png",
      x: 0,
      y: 0,
      w: W(),
      h: H(),
      opacity: 1,
      onTop: true,
      clickThrough: false,
      hidden: false,
      showOver: [],
      view: liveFrame ? { region: { x: 0, y: 0, w: 800, h: 450 }, fps: 10 } : null,
      owned: true,
      createdMs: Date.now(),
      items: null,
      badges: [],
    },
  ],
  frame_keys: () => undefined,
  live_start: () => ({ session: 1, warn: null }),
  live_stop: () => undefined,
  live_ack: () => undefined,
  live_pause: () => undefined,
  live_fps: () => undefined,
  live_display: () => undefined,
  live_repick: () => undefined,
  live_show_in_recordings: (a: { on?: boolean }) => !!a?.on,
  frame_bar: () => undefined,
  frame_bar_state: () => ({ mini: false, locked: false }),
  frame_bar_set: () => undefined,
  frame_update: () => undefined,
  // Where the strip goes: the real window grows by the strip and says on which side (below the picture here).
  // The picture keeps the window minus the strip, as the real window does after it grows (else the strip sits below the page).
  frame_chrome: (a: { height?: number }) => {
    const strip = Math.max(0, Math.round(Number(a?.height) || 0));
    const side = strip ? "bottom" : "none";
    setTimeout(() => emit("lastshot://frame-content", { w: W(), h: Math.max(1, H() - strip), side, chrome: strip }), 0);
    return side;
  },
  frame_set_rect: () => undefined,
  frame_raise: () => undefined,
  frame_cursor: () => [0, 0],
  frame_get_hotkey: () => "",
  float_places: () => ({}),
  // Snip (?snip): the open in flight; the live hub over a game (&live) has keys and no focus.
  snip_ready: () =>
    live
      ? { seq: 1, bar: true, replay: { on: false, buffer_seconds: 120, buffered_seconds: 0 }, keys: { mods: "Ctrl+Alt", lengths: [{ seconds: 30, key: "1" }, { seconds: 60, key: "2" }, { seconds: 120, key: "3" }, { seconds: null, key: "4" }], shot: "P", close: "Esc", record: "R", recording: false, kind: "borderless", wheel: true, focus: false } }
      : { seq: 1, bar: false },
  snip_get_capture: () => ({
    seq: 1,
    image: "",
    width: W(),
    height: H(),
    windows: [{ x: Math.round(W() * 0.6), y: Math.round(H() * 0.3), w: Math.round(W() * 0.3), h: Math.round(H() * 0.4), title: "Small window" }],
    start_mode: q.has("hub") ? "hub" : "shot",
    monitors: [{ x: 0, y: 0, w: W(), h: H() }],
    home: 0,
    origin: [0, 0],
    active: null,
    pointer: null,
  }),
  snip_picture: () => bmp(W(), H()),
  snip_cleared: () => undefined,
  snip_shown: () => undefined,
  recent_shots: () => [],
  snip_live: () => undefined,
  snip_live_areas: () => undefined,
  // A save from the hub: a clip of the length asked (nothing is written).
  save_instant_replay: ({ maxSeconds }) => ({ path: "C:/Users/You/Videos/Lastshot/Saved.mp4", file_name: "Saved.mp4", title: "Saved", duration_seconds: (maxSeconds as number | undefined) ?? 60, size_bytes: 1e7, created_unix_ms: Date.now() }),
  snip_close: () => undefined,
  // Draw on screen (?present).
  present_info: () => ({ bar_window: false, avoid: null, width: W(), height: H(), monitors: [{ x: 0, y: 0, w: W(), h: H() }], home: 0 }),
  present_through: () => undefined,
  // The Pop-outs panel and the Draw bar window (?drawbar): what they ask for; the bar echoes its commands like the drawing window does (Esc: a menu first, then the mouse back).
  list_windows: () => [{ exe: "aimingpro.exe", title: "Aiming.Pro" }, { exe: "Notepad.exe", title: "notes.txt - Notepad" }],
  frame_closed: () => [],
  draw_bar_info: () => ({ work: { x: 0, y: 0, w: W(), h: H() }, avoid: null }),
  draw_bar_get_state: () => drawState,
  draw_bar_cmd: (a: { cmd: { t: string; id?: string; on?: boolean; open?: boolean; key?: string } }) => {
    const c = a.cmd;
    if (c.t === "tool") drawState = { ...drawState, tool: c.id, mouse: false };
    else if (c.t === "mouse") drawState = { ...drawState, mouse: !!c.on };
    else if (c.t === "menu") drawMenu = !!c.open;
    else if (c.t === "key" && c.key === "Enter") drawState = { ...drawState, mouse: true };
    else if (c.t === "key" && c.key === "Escape") {
      if (drawMenu) drawState = { ...drawState, closeMenus: drawState.closeMenus + 1 };
      else drawState = { ...drawState, mouse: true };
    }
    emit("lastshot://draw-state", drawState);
  },
  draw_bar_place: () => undefined,
  draw_bar_fit: () => undefined,
  get_bar_state: () => ({ recording: null, countdown: null, micMuted: false, micOn: false, replayOn: true, hotkeyRecord: "Alt+F9", hotkeyPause: "", hotkeySave: "Alt+F10", hotkeySnip: "Alt+S", hotkeyMark: "", hotkeyRecMic: "" }),
});
