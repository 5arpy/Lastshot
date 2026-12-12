// Draws the README illustrations: assets/readme/<name>-dark.svg and -light.svg, plus the module
// icons (icon-<module>.svg). No screenshots or footage: stylised mockups in Lastshot's own look
// (src/index.css colours, the module window icons of src/lib/windowIcon.ts, the tab glyphs of
// src/components/TabIcon.tsx). Run: node scripts/readme-art.mjs  (prints sizes and any text that
// may not fit its box).
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const OUT = join(dirname(fileURLToPath(import.meta.url)), "..", "assets", "readme");

// ---------------------------------------------------------------- tokens
const THEMES = {
  dark: {
    stage0: "#101117", stage1: "#171922", glowOp: 0.24,
    chrome: "#0e0f13", app: "#15161b", s1: "#1c1e25", s2: "#23262f", s3: "#20222a", s4: "#2a2d37",
    pop: "#2b2f3b", line: "#2c2f3a", line2: "#343845", line3: "#414656",
    ink: "#e4e6ee", ink2: "#c9cdd8", ink3: "#a0a6b6", ink4: "#8e95a6", ink5: "#646b7d",
    acc: "#5d72db", accFg: "#a3b4ff", wash: "#262b40", ok: "#5fd3a0", warn: "#f0b860", danger: "#f47c7c",
    shadow: "#000000", shadowOp: 0.5, skel: "#343845", hl0: "#a3b4ff", hl1: "#f08aa8", video: "#0b0c10",
  },
  light: {
    stage0: "#f5f7fa", stage1: "#e8ecf2", glowOp: 0.16,
    chrome: "#dde1e6", app: "#e9ecef", s1: "#f8f9fa", s2: "#eceff2", s3: "#f1f3f5", s4: "#e3e7eb",
    pop: "#ffffff", line: "#d3d9e0", line2: "#cdd5df", line3: "#bcc5cf",
    ink: "#0f172a", ink2: "#334155", ink3: "#475569", ink4: "#586780", ink5: "#94a3b8",
    acc: "#2563eb", accFg: "#2058e0", wash: "#e7eef9", ok: "#047857", warn: "#b45309", danger: "#dc2626",
    shadow: "#0f172a", shadowOp: 0.16, skel: "#d3d9e0", hl0: "#4a5bc4", hl1: "#c2416b", video: "#0b0c10",
  },
};

// Module colours: the window icons (windowIcon.ts LOOKS) and, for the capture modules, the Home cards.
const MODS = {
  lastshot: { from: "#6b80e4", to: "#4a5bc4", glyph: null },
  replay: { from: "#6b80e4", to: "#4a5bc4", glyph: "replay" },
  record: { from: "#f0596f", to: "#c4304c", glyph: "record" },
  snip: { from: "#2ec5de", to: "#1688a8", glyph: "snip" },
  hub: { from: "#ef8556", to: "#c4502a", glyph: "hub" },
  viewer: { from: "#58a6f2", to: "#2f6fd0", glyph: "picture" },
  files: { from: "#e9b04f", to: "#c27c22", glyph: "folder" },
  editor: { from: "#a072ea", to: "#6a3fc4", glyph: "editor" },
  studio: { from: "#ea6f9e", to: "#bf3f70", glyph: "studio" },
  audio: { from: "#3fc4a2", to: "#22876f", glyph: "audio" },
  notes: { from: "#97d35e", to: "#5c9a2f", glyph: "notes" },
  share: { from: "#7f87f2", to: "#5058c8", glyph: "share" },
  text: { from: "#8f9ab2", to: "#5a6482", glyph: "text" },
};

// 16 px line glyphs: the tab icons (TabIcon.tsx) and a few more in the same hand.
const GL = {
  home: "M2.5 7.2 8 2.8l5.5 4.4V13a.5.5 0 0 1-.5.5H9.5V10h-3v3.5H3a.5.5 0 0 1-.5-.5z",
  clips: "M2.5 3.5h11v9h-11zM2.5 6h11M2.5 10h11M5 3.5v9M11 3.5v9",
  editor: "M2.5 4h11M2.5 8h7M2.5 12h9M11.5 6.5v3M14 6.5v3M13 2.5v3",
  studio: "M2.5 3.5h11v7h-11zM6 13.5h4M8 10.5v3M6.5 5.5l3 1.5-3 1.5z",
  audio: "M3.5 3v10M8 3v10M12.5 3v10M2 10h3M6.5 5.5h3M11 8.5h3",
  notes: "M3.5 2.5h9v11h-9zM5.5 5.5h5M5.5 8h5M5.5 10.5h3",
  viewer: "M2.5 3.5h11v9h-11zM6.8 6l3.4 2-3.4 2z",
  replay: "M3 8a5 5 0 1 0 1.6-3.7M3 3v2.5h2.5M8 5.5V8l1.8 1.2",
  snip: "M2.5 5.5v-2a1 1 0 0 1 1-1h2M10.5 2.5h2a1 1 0 0 1 1 1v2M13.5 10.5v2a1 1 0 0 1-1 1h-2M5.5 13.5h-2a1 1 0 0 1-1-1v-2",
  record: "M2.5 3.5h11v8h-11zM6 14h4M8 11.5V14M8 6a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3z",
  folder: "M2 4.5a1 1 0 0 1 1-1h3l1.5 1.7H13a1 1 0 0 1 1 1V11.5a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1z",
  picture: "M2.5 3.5h11v9h-11zM2.5 11l3.5-3.5 2.5 2.5 2-2 3 3M10.5 6.2h.01",
  sound: "M6 12V4.2l6-1.2v7.8M6 12a1.6 1.6 0 1 1-1.6-1.6A1.6 1.6 0 0 1 6 12zm6-1.2a1.6 1.6 0 1 1-1.6-1.6 1.6 1.6 0 0 1 1.6 1.6z",
  search: "M7 12a5 5 0 1 0 0-10 5 5 0 0 0 0 10zM10.8 10.8l3.2 3.2",
  text: "M3.5 2.5h9v11h-9zM5.5 5h5M5.5 7.5h5M5.5 10h5M5.5 12h2.5",
  pdf: "M3.5 2.5h6l3 3v8h-9zM9.5 2.5v3h3M5.5 9.5h5M5.5 11.5h3",
  hub: "M2.5 2.5h4.5v4.5H2.5zM9 2.5h4.5v4.5H9zM2.5 9h4.5v4.5H2.5zM9 9h4.5v4.5H9z",
  share: "M8 10V2.5M5 5.5l3-3 3 3M3.5 9v4.5h9V9",
  check: "M3.5 8.5l3 3 6-7",
  play: "M5 3.2v9.6l7.6-4.8z",
  pause: "M5.5 3.5v9M10.5 3.5v9",
  stop: "M4 4h8v8H4z",
  mic: "M8 2.5a2 2 0 0 0-2 2V8a2 2 0 0 0 4 0V4.5a2 2 0 0 0-2-2zM4.5 7.5a3.5 3.5 0 0 0 7 0M8 11v2.5",
  flag: "M4 13.5V2.5M4 3h7.5l-1.8 2.7 1.8 2.8H4",
  star: "M8 2.2l1.8 3.7 4 .6-2.9 2.8.7 4L8 11.4l-3.6 1.9.7-4L2.2 6.5l4-.6z",
  window: "M2.5 3.5h11v9h-11zM2.5 6h11",
  screen: "M2 3h12v8H2zM6 13.5h4",
  T: "M3.5 3.5h9M8 3.5v9",
  dropper: "M10.5 2.5l3 3-1.5 1.5-3-3zM9.5 5.5l-6 6v2h2l6-6",
  clock: "M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM8 5v3l2 1.5",
  scroll: "M8 2.5v11M5 5l3-2.5L11 5M5 11l3 2.5 3-2.5",
  pin: "M6 2.5h4l-.5 4 2 2v1h-7v-1l2-2zM8 9.5v4",
  back: "M10 3.5 5.5 8l4.5 4.5",
  fwd: "M6 3.5 10.5 8 6 12.5",
  up: "M8 13V3.5M4 7.5l4-4 4 4",
  down: "M4.5 6.5 8 10l3.5-3.5",
  arrowDown: "M8 2.5v11M4 9.5l4 4 4-4",
  speaker: "M3 6v4h2.5L9 13V3L5.5 6zM11 5.5a3.5 3.5 0 0 1 0 5",
  muted: "M3 6v4h2.5L9 13V3L5.5 6zM11 6l3.5 4M14.5 6 11 10",
  list: "M3 4h10M3 8h10M3 12h10",
  grid: "M3 3h4v4H3zM9 3h4v4H9zM3 9h4v4H3zM9 9h4v4H9z",
  copy: "M5.5 5.5h7v8h-7zM3.5 10.5v-8h7",
  chat: "M2.5 3.5h11v7.5H7l-3 2.5v-2.5H2.5z",
  shield: "M8 2l5 2v4c0 3-2.2 5.2-5 6-2.8-.8-5-3-5-6V4z M5.6 8l1.7 1.7 3.2-3.4",
  person: "M8 8a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM3 13.5c.6-2.5 2.6-3.8 5-3.8s4.4 1.3 5 3.8",
  noperson: "M8 8a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM3 13.5c.6-2.5 2.6-3.8 5-3.8s4.4 1.3 5 3.8M2 2l12 12",
  chip: "M4 4h8v8H4zM6.5 6.5h3v3h-3zM6 2v2M10 2v2M6 12v2M10 12v2M2 6h2M2 10h2M12 6h2M12 10h2",
  gamepad: "M4.5 5h7a3 3 0 0 1 2.9 3.7l-.6 2.6a1.6 1.6 0 0 1-2.8.6L9.6 10.5H6.4L5 11.9a1.6 1.6 0 0 1-2.8-.6l-.6-2.6A3 3 0 0 1 4.5 5zM5 7v2.5M3.8 8.2h2.5",
  code: "M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5",
  box: "M3 5l5-2.5L13 5v6l-5 2.5L3 11zM3 5l5 2.5L13 5M8 7.5v6",
  nocloud: "M4.5 12h7a2.5 2.5 0 0 0 .3-5A4 4 0 0 0 4 7.5 2.3 2.3 0 0 0 4.5 12zM2.5 2.5l11 11",
  globe: "M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM2.5 8h11M8 2.5c-2 2-2 9 0 11M8 2.5c2 2 2 9 0 11",
  note: "M6 12V4.2l6-1.2v7.8M6 12a1.6 1.6 0 1 1-1.6-1.6A1.6 1.6 0 0 1 6 12zm6-1.2a1.6 1.6 0 1 1-1.6-1.6 1.6 1.6 0 0 1 1.6 1.6z",
  undo: "M5.5 4 2.5 7l3 3M2.5 7h7a3.5 3.5 0 0 1 0 7H8",
  split: "M8 2v12M5 4.5h6M5 11.5h6",
  phone: "M5 2.5h6v11H5zM7 11.5h2",
  file: "M4 2.5h5l3 3v8H4zM9 2.5v3h3",
  prev: "M4 3.5v9M12 3.5 6 8l6 4.5z",
  next: "M12 3.5v9M4 3.5 10 8l-6 4.5z",
  pen: "M11 2.5l2.5 2.5-7.5 7.5-3.5 1 1-3.5zM9.5 4l2.5 2.5",
  stepB: "M10.5 4 6 8l4.5 4",
  stepF: "M5.5 4 10 8l-4.5 4",
};
const CORN_SMALL = "M184 324V248a64 64 0 0 1 64-64h76M700 184h76a64 64 0 0 1 64 64v76M840 700v76a64 64 0 0 1-64 64h-76M324 840h-76a64 64 0 0 1-64-64v-76";
const CORN_LOGO = "M232 380V300a68 68 0 0 1 68-68h80M644 232h80a68 68 0 0 1 68 68v80M792 644v80a68 68 0 0 1-68 68h-80M380 792h-80a68 68 0 0 1-68-68v-80";
const PLAY_LOGO = "M404 380v264a20 20 0 0 0 30 17l218-132a20 20 0 0 0 0-34L434 363a20 20 0 0 0-30 17z";

const FONT = "'Segoe UI Variable Display','Segoe UI',system-ui,-apple-system,BlinkMacSystemFont,'Helvetica Neue',Arial,sans-serif";
const MONO = "'Cascadia Code','Cascadia Mono',Consolas,'SF Mono',Menlo,monospace";

// ---------------------------------------------------------------- helpers
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const r1 = (v) => Math.round(v * 10) / 10;
const r4 = (v) => Math.round(v * 10000) / 10000;

/** A rough width of Segoe UI text (wider fonts on other systems are covered by the 8 % margin in text()). */
function est(s, size, bold) {
  let w = 0;
  for (const ch of s) {
    if (ch === " ") w += 0.27;
    else if ("iljI.,:;|!'`".includes(ch)) w += 0.25;
    else if ("ftr()[]{}-/1".includes(ch)) w += 0.37;
    else if ("mwMW@%".includes(ch)) w += 0.85;
    else if (ch >= "A" && ch <= "Z") w += 0.63;
    else if (ch >= "0" && ch <= "9") w += 0.55;
    else w += 0.53;
  }
  return w * size * (bold ? 1.06 : 1);
}

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Pictures inside the mockups (a 160 x 90 grid, sliced to any box): invented, never footage.
const SCENES = {
  arena: (id) => `<symbol id="${id}" viewBox="0 0 160 90" preserveAspectRatio="xMidYMid slice"><linearGradient id="${id}a" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1e2142"/><stop offset=".6" stop-color="#5a3d78"/><stop offset="1" stop-color="#ec8a5e"/></linearGradient><rect width="160" height="64" fill="url(#${id}a)"/><circle cx="104" cy="52" r="10" fill="#ffd9a0" opacity=".85"/><path d="M0 60 18 52l16 5 18-9 18 8 22-6 26 8 22-7 20 5v8H0z" fill="#3a2d55"/><rect y="62" width="160" height="28" fill="#211d30"/><path d="M80 62 30 90M80 62l50 28" stroke="#2e2944" stroke-width=".8"/><path d="M0 22h40v68H0z" fill="#2b2742"/><path d="M40 26l10 6v58H40z" fill="#221f36"/><path d="M126 16h34v74h-34z" fill="#302b48"/><path d="M116 24l10-8v74h-10z" fill="#27233d"/><path d="M0 34h40M0 48h40M126 30h34M126 46h34" stroke="#3a3556" stroke-width=".8"/><path d="M66 58h24v16H66z" fill="#3b3454"/><path d="M66 58l24 16M90 58 66 74" stroke="#4a4266" stroke-width=".6"/><circle cx="86" cy="50" r="2" fill="#ff5f6d"/><path d="M80 40v3.5M80 47.5V51M74.5 45.5H78M82 45.5h3.5" stroke="#fff" stroke-width=".7" stroke-linecap="round"/></symbol>`,
  race: (id) => `<symbol id="${id}" viewBox="0 0 160 90" preserveAspectRatio="xMidYMid slice"><linearGradient id="${id}a" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#3f9df0"/><stop offset="1" stop-color="#c4e8ff"/></linearGradient><rect width="160" height="52" fill="url(#${id}a)"/><path d="M0 50 26 40l22 7 30-12 28 10 24-8 30 9v8H0z" fill="#6fae7a"/><rect y="52" width="160" height="38" fill="#3f8f4c"/><path d="M72 52h16l62 38H10z" fill="#4a4f5c"/><path d="M80 54v3M80 61v5M80 71v8" stroke="#f4f4f4" stroke-width="1.3"/><path d="M72 52 10 90M88 52l62 38" stroke="#e9e9ef" stroke-width="1"/><path d="M68 72h24l2 8H66z" fill="#e84855"/><path d="M71 73.5h18l1 3H70z" fill="#1b1f2b"/><circle cx="118" cy="14" r="7" fill="#fff6d0" opacity=".9"/></symbol>`,
  city: (id) => `<symbol id="${id}" viewBox="0 0 160 90" preserveAspectRatio="xMidYMid slice"><linearGradient id="${id}a" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#0f1733"/><stop offset="1" stop-color="#34407a"/></linearGradient><rect width="160" height="90" fill="url(#${id}a)"/><circle cx="128" cy="18" r="6" fill="#f3f0d7"/><path d="M0 44h18v46H0zM22 30h20v60H22zM46 50h14v40H46zM64 22h18v68H64zM86 40h22v50H86zM112 34h16v56h-16zM132 48h28v42h-28z" fill="#0b1022"/><path d="M26 36h3v3h-3zM34 36h3v3h-3zM26 46h3v3h-3zM68 28h3v3h-3zM76 34h3v3h-3zM68 44h3v3h-3zM90 46h3v3h-3zM100 52h3v3h-3zM116 40h3v3h-3zM116 56h3v3h-3zM136 54h3v3h-3zM146 62h3v3h-3zM4 50h3v3H4zM50 58h3v3h-3z" fill="#ffd27a" opacity=".85"/><rect y="82" width="160" height="8" fill="#070a16"/></symbol>`,
  sunset: (id) => `<symbol id="${id}" viewBox="0 0 160 90" preserveAspectRatio="xMidYMid slice"><linearGradient id="${id}a" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#3b2f7a"/><stop offset=".55" stop-color="#c0598a"/><stop offset="1" stop-color="#ffb36b"/></linearGradient><linearGradient id="${id}b" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ff9e6b"/><stop offset="1" stop-color="#3b2f7a"/></linearGradient><rect width="160" height="62" fill="url(#${id}a)"/><circle cx="84" cy="54" r="14" fill="#ffe3a3"/><path d="M0 52 30 32l22 14 26-20 26 18 24-14 32 20v14H0z" fill="#7b4a93"/><path d="M0 60 24 46l26 10 30-14 32 16 28-8 20 6v6H0z" fill="#432c70"/><rect y="62" width="160" height="28" fill="url(#${id}b)"/><path d="M72 66h24M76 70h16M79 74h10" stroke="#ffe3a3" stroke-width="1.2" opacity=".7"/></symbol>`,
  sea: (id) => `<symbol id="${id}" viewBox="0 0 160 90" preserveAspectRatio="xMidYMid slice"><linearGradient id="${id}a" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#7cc6ff"/><stop offset="1" stop-color="#e3f5ff"/></linearGradient><linearGradient id="${id}b" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#2c86d1"/><stop offset="1" stop-color="#174f86"/></linearGradient><rect width="160" height="54" fill="url(#${id}a)"/><rect y="52" width="160" height="38" fill="url(#${id}b)"/><path d="M92 53c8-12 26-14 40 0z" fill="#3aa56e"/><path d="M88 53h48" stroke="#f1dca0" stroke-width="2"/><path d="M110 42c-2-8 0-14 4-18M114 24c-6 0-9 3-10 5M114 24c5-1 9 1 10 4" stroke="#2f6b3e" stroke-width="1.4" fill="none"/><path d="M14 64h20M40 72h24M100 70h18M120 80h26" stroke="#9fd2ff" stroke-width="1" opacity=".6"/><circle cx="34" cy="18" r="8" fill="#fff8dc"/></symbol>`,
  desk: (id) => `<symbol id="${id}" viewBox="0 0 160 90" preserveAspectRatio="xMidYMid slice"><linearGradient id="${id}a" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#1d2340"/><stop offset="1" stop-color="#3a2f6b"/></linearGradient><rect width="160" height="90" fill="url(#${id}a)"/><circle cx="36" cy="18" r="46" fill="#5d72db" opacity=".35"/><circle cx="132" cy="82" r="56" fill="#f08aa8" opacity=".22"/><circle cx="112" cy="6" r="26" fill="#3fc4a2" opacity=".2"/></symbol>`,
};

class Fig {
  constructor(name, theme, w, h, { title, glow = "lastshot", glowAt = [0.7, 0.45] } = {}) {
    Object.assign(this, { name, theme, w, h, title, t: THEMES[theme], defs: [], body: [], css: "", n: 0, cache: new Map(), warns: [] });
    const g = this.def("glow", (id) => `<radialGradient id="${id}"><stop offset="0" stop-color="${MODS[glow].from}" stop-opacity="${this.t.glowOp}"/><stop offset="1" stop-color="${MODS[glow].from}" stop-opacity="0"/></radialGradient>`);
    const st = this.lin(this.t.stage0, this.t.stage1, { x2: 0, y2: 1 });
    this.add(`<rect width="${w}" height="${h}" rx="28" fill="url(#${st})"/>`, `<ellipse cx="${r1(w * glowAt[0])}" cy="${r1(h * glowAt[1])}" rx="${r1(w * 0.45)}" ry="${r1(h * 0.6)}" fill="url(#${g})"/>`);
  }
  id(p = "i") {
    return p + (++this.n).toString(36);
  }
  def(key, make) {
    if (!this.cache.has(key)) {
      const id = this.id("d");
      this.cache.set(key, id);
      this.defs.push(make(id));
    }
    return this.cache.get(key);
  }
  lin(from, to, { x1 = 0, y1 = 0, x2 = 1, y2 = 1, op1 = 1, op2 = 1 } = {}) {
    return this.def(`lin${from}${to}${x1}${y1}${x2}${y2}${op1}${op2}`, (id) => `<linearGradient id="${id}" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"><stop offset="0" stop-color="${from}"${op1 < 1 ? ` stop-opacity="${op1}"` : ""}/><stop offset="1" stop-color="${to}"${op2 < 1 ? ` stop-opacity="${op2}"` : ""}/></linearGradient>`);
  }
  shadow() {
    return this.def("shadow", (id) => `<filter id="${id}" x="-15%" y="-15%" width="130%" height="140%"><feDropShadow dx="0" dy="12" stdDeviation="16" flood-color="${this.t.shadow}" flood-opacity="${this.t.shadowOp}"/></filter>`);
  }
  add(...s) {
    this.body.push(...s);
    return this;
  }
  rect(x, y, w, h, r, fill, extra = "") {
    return `<rect x="${r1(x)}" y="${r1(y)}" width="${r1(w)}" height="${r1(h)}"${r ? ` rx="${r}"` : ""} fill="${fill}"${extra ? " " + extra : ""}/>`;
  }
  text(x, y, s, { size = 20, weight = 400, fill, anchor, mono, max, op, ls } = {}) {
    if (max) {
      const w = mono ? s.length * 0.6 * size : est(s, size, weight >= 600);
      if (w * 1.08 > max) this.warns.push(`"${s}" ~${Math.round(w)}px in ${max}px`);
    }
    return `<text x="${r1(x)}" y="${r1(y)}" font-size="${r1(size)}"${weight !== 400 ? ` font-weight="${weight}"` : ""}${anchor ? ` text-anchor="${anchor}"` : ""}${mono ? ' class="m"' : ""}${op != null ? ` opacity="${op}"` : ""}${ls ? ` letter-spacing="${ls}"` : ""} fill="${fill ?? this.t.ink}">${esc(s)}</text>`;
  }
  width(s, size, weight = 400, mono = false) {
    return mono ? s.length * 0.6 * size : est(s, size, weight >= 600);
  }
  skel(x, y, w, h = 12, fill) {
    return this.rect(x, y, w, h, h / 2, fill ?? this.t.skel);
  }
  glyph(name, x, y, size, color, { sw = 1.4, fill = "none" } = {}) {
    const d = GL[name];
    if (!d) throw new Error("no glyph " + name);
    return `<path d="${d}" transform="translate(${r1(x)} ${r1(y)}) scale(${r4(size / 16)})" fill="${fill}" stroke="${color}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round"/>`;
  }
  icon(mod, x, y, size) {
    const L = MODS[mod];
    const g = this.lin(L.from, L.to);
    const inner = L.glyph ? `<path d="${GL[L.glyph]}" transform="translate(248 248) scale(33)" stroke-width="1.6"/>` : `<path d="${PLAY_LOGO}" fill="#fff" stroke="none"/>`;
    return `<g transform="translate(${r1(x)} ${r1(y)}) scale(${r4(size / 1024)})"><rect x="48" y="48" width="928" height="928" rx="210" fill="url(#${g})"/><g fill="none" stroke="#fff" stroke-linecap="round" stroke-linejoin="round"><path d="${L.glyph ? CORN_SMALL : CORN_LOGO}" stroke-width="${L.glyph ? 48 : 64}"/>${inner}</g></g>`;
  }
  scene(kind, x, y, w, h, r = 0) {
    const sid = this.def("sc" + kind, (id) => SCENES[kind](id));
    const use = `<use href="#${sid}" x="${r1(x)}" y="${r1(y)}" width="${r1(w)}" height="${r1(h)}"/>`;
    if (!r) return use;
    const cp = this.id("c");
    this.defs.push(`<clipPath id="${cp}"><rect x="${r1(x)}" y="${r1(y)}" width="${r1(w)}" height="${r1(h)}" rx="${r}"/></clipPath>`);
    return `<g clip-path="url(#${cp})">${use}</g>`;
  }
  /** A key cap; returns [svg, width]. */
  kbd(x, y, label, size = 24) {
    const t = this.t;
    const w = Math.max(size * 1.7, this.width(label, size, 600) + size * 1.1);
    const h = size * 1.75;
    return [
      `<g>${this.rect(x, y + 3, w, h, 10, t.line3)}${this.rect(x, y, w, h, 10, t.s2, `stroke="${t.line3}"`)}${this.text(x + w / 2, y + h * 0.66, label, { size, weight: 600, anchor: "middle", fill: t.ink })}</g>`,
      w,
    ];
  }
  /** Keys joined by "+"; returns [svg, width]. */
  keys(x, y, labels, size = 24) {
    let out = "";
    let cx = x;
    labels.forEach((l, i) => {
      if (i) {
        out += this.text(cx + size * 0.55, y + size * 1.2, "+", { size: size * 0.9, fill: this.t.ink5, anchor: "middle" });
        cx += size * 1.1;
      }
      const [s, w] = this.kbd(cx, y, l, size);
      out += s;
      cx += w;
    });
    return [out, cx - x];
  }
  /** A rounded label; returns [svg, width]. */
  pill(x, y, label, { size = 18, h, fill, stroke, color, pad, glyph, glyphColor, mono, weight = 400 } = {}) {
    const t = this.t;
    h ??= size * 2;
    pad ??= size * 0.8;
    const gw = glyph ? size + 6 : 0;
    const w = this.width(label, size, weight, mono) + pad * 2 + gw;
    let s = this.rect(x, y, w, h, h / 2, fill ?? t.s2, stroke === false ? "" : `stroke="${stroke ?? t.line2}"`);
    if (glyph) s += this.glyph(glyph, x + pad - 2, y + (h - size) / 2, size, glyphColor ?? color ?? t.ink3);
    s += this.text(x + pad + gw, y + h / 2 + size * 0.35, label, { size, fill: color ?? t.ink2, mono, weight });
    return [s, w];
  }
  /** An app window with its tab strip; the body starts at y + 52. */
  win(x, y, w, h, tabs = [], { shadow = true } = {}) {
    const t = this.t;
    let s = `<g${shadow ? ` filter="url(#${this.shadow()})"` : ""}>${this.rect(x, y, w, h, 16, t.app, `stroke="${t.line2}"`)}</g>`;
    s += `<path d="M${x + 16} ${y + 0.5}H${x + w - 16}a15.5 15.5 0 0 1 15.5 15.5V${y + 52}H${x + 0.5}V${y + 16}A15.5 15.5 0 0 1 ${x + 16} ${y + 0.5}z" fill="${t.chrome}"/>`;
    let tx = x + 14;
    tabs.forEach((tab, i) => {
      const lw = this.width(tab.label, 18, 400);
      const tw = Math.min(280, lw + 70);
      const active = !!tab.active;
      if (active) s += `<path d="M${tx} ${y + 52}V${y + 18}a10 10 0 0 1 10-10H${tx + tw - 10}a10 10 0 0 1 10 10V${y + 52}z" fill="${t.app}"/>`;
      s += this.glyph(tab.icon, tx + 14, y + 21, 18, active ? t.ink2 : t.ink4);
      s += this.text(tx + 42, y + 36, tab.label, { size: 18, fill: active ? t.ink : t.ink4, max: tw - 50 });
      if (!active && i < tabs.length - 1 && !tabs[i + 1].active) s += this.rect(tx + tw - 1, y + 18, 1, 20, 0, t.line3);
      tx += tw + 2;
    });
    s += this.glyph("newtab" in GL ? "newtab" : "up", tx + 10, y + 19, 16, t.ink5);
    const cx = x + w - 150;
    s += `<path d="M${cx} ${y + 27}h14M${cx + 54} ${y + 20}h13v13h-13zM${cx + 108} ${y + 20}l13 13M${cx + 121} ${y + 20}l-13 13" stroke="${t.ink4}" stroke-width="1.6" fill="none" stroke-linecap="round"/>`;
    return s;
  }
  panel(x, y, w, h, { fill, r = 18, shadow = true, stroke } = {}) {
    const t = this.t;
    const body = this.rect(x, y, w, h, r, fill ?? t.s1, `stroke="${stroke ?? t.line2}"`);
    return shadow ? `<g filter="url(#${this.shadow()})">${body}</g>` : body;
  }
  wave(x, y, w, h, n, seed, colorA, colorB, splitAt = Infinity, sw) {
    const rnd = rng(seed);
    const step = w / n;
    let a = "";
    let b = "";
    let v = 0.5;
    for (let i = 0; i < n; i++) {
      v = Math.max(0.12, Math.min(1, v * 0.55 + rnd() * 0.6 + (Math.sin(i / 7) + 1) * 0.08));
      const px = r1(x + i * step + step / 2);
      const amp = r1((h / 2) * v);
      const seg = `M${px} ${r1(y + h / 2 - amp)}v${r1(amp * 2)}`;
      if (px < splitAt) a += seg;
      else b += seg;
    }
    const width = sw ?? r1(step * 0.55);
    return `<path d="${a}" stroke="${colorA}" stroke-width="${width}" stroke-linecap="round"/>` + (b ? `<path d="${b}" stroke="${colorB}" stroke-width="${width}" stroke-linecap="round"/>` : "");
  }
  toString() {
    const css = `text{font-family:${FONT}}text.m{font-family:${MONO}}${this.css}@media (prefers-reduced-motion:reduce){*{animation:none!important}}`;
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${this.w} ${this.h}" width="${this.w}" height="${this.h}" role="img" aria-label="${esc(this.title)}"><title>${esc(this.title)}</title><style>${css}</style><defs>${this.defs.join("")}</defs>${this.body.join("")}</svg>`;
  }
}
GL.newtab = "M8 3.5v9M3.5 8h9";

// ---------------------------------------------------------------- figures
const FIGS = {};

FIGS.hero = (theme) => {
  const f = new Fig("hero", theme, 1600, 780, { title: "Lastshot: capture anything, open everything. One small, free app for Windows.", glowAt: [0.72, 0.42] });
  const t = f.t;
  f.css = `@keyframes pulse{50%{opacity:.3}}.pulse{animation:pulse 2.4s ease-in-out infinite}@keyframes rise{from{opacity:0;transform:translateY(18px)}}.toast{animation:rise .7s ease-out .9s both}`;
  const hl = f.lin(t.hl0, t.hl1, { x2: 1, y2: 0 });
  f.add(f.icon("lastshot", 90, 112, 96));
  f.add(f.text(202, 180, "Lastshot", { size: 56, weight: 700, max: 400 }));
  f.add(f.text(96, 318, "Capture anything.", { size: 76, weight: 700, max: 720 }));
  f.add(`<text x="96" y="404" font-size="76" font-weight="700" fill="url(#${hl})">Open everything.</text>`);
  f.add(f.text(96, 470, "Instant replay, recording, screenshots, and a viewer", { size: 26, fill: t.ink3, max: 720 }));
  f.add(f.text(96, 506, "for every file. One small, free app for Windows.", { size: 26, fill: t.ink3, max: 720 }));
  const [ks, kw] = f.keys(96, 548, ["Alt", "C"], 26);
  f.add(ks, f.text(96 + kw + 18, 582, "saves the last minute.", { size: 26, fill: t.ink2, max: 400 }));
  let cx = 96;
  for (const c of ["Free", "Under 10 MB", "No account", "Local only"]) {
    const [s, w] = f.pill(cx, 636, c, { size: 20, h: 44 });
    f.add(s);
    cx += w + 12;
  }
  // The app window: Home with the modules.
  const X = 840, Y = 96, W = 680, H = 600;
  f.add(f.win(X, Y, W, H, [{ icon: "home", label: "Home", active: true }, { icon: "picture", label: "sunset.png" }, { icon: "notes", label: "Session notes" }]));
  f.add(`<circle class="pulse" cx="870" cy="184" r="6" fill="${t.ok}"/>`, f.text(886, 191, "Instant replay on · keeping the last 1:00", { size: 19, fill: t.ink3, max: 560 }));
  const acts = [["replay", "Save replay", "Alt+C"], ["record", "Record", "Alt+R"], ["snip", "Screenshot", "Alt+Shift+S"]];
  acts.forEach(([m, name, key], i) => {
    const x = 864 + i * 216, y = 208;
    f.add(f.rect(x, y, 200, 124, 16, t.s1, `stroke="${t.line}"`), f.icon(m, x + 14, y + 14, 50), f.text(x + 20, y + 90, name, { size: 21, weight: 600, max: 170 }), f.text(x + 20, y + 113, key, { size: 15, mono: true, fill: t.ink4, max: 170 }));
  });
  const mods = [["viewer", "Viewer", "Every file"], ["files", "Files", "Any folder"], ["editor", "Editor", "Cut and caption"], ["audio", "Audio", "Every app"], ["notes", "Notes", "Markdown"], ["hub", "Hub", "Ctrl+Alt+S"]];
  mods.forEach(([m, name, sub], i) => {
    const x = 864 + (i % 3) * 216, y = 348 + Math.floor(i / 3) * 156;
    f.add(f.rect(x, y, 200, 140, 16, t.s3, `stroke="${t.line}"`), f.icon(m, x + 14, y + 14, 54), f.text(x + 20, y + 100, name, { size: 21, weight: 600, max: 170 }), f.text(x + 20, y + 124, sub, { size: 16, fill: t.ink4, max: 170 }));
  });
  // The save card.
  f.add(`<g class="toast">${f.panel(1170, 662, 390, 96, { fill: t.pop })}${f.rect(1190, 684, 52, 52, 14, t.acc)}${f.glyph("check", 1202, 696, 28, "#fff", { sw: 2 })}${f.text(1258, 706, "Replay saved · 1:00", { size: 22, weight: 600, max: 290 })}${f.text(1258, 736, "Arena · ready to share", { size: 18, fill: t.ink3, max: 290 })}</g>`);
  return f;
};

FIGS.replaces = (theme) => {
  const f = new Fig("replaces", theme, 1600, 280, { title: "Instead of Game Bar, Snipping Tool, Photos, Media Player, Notepad and the volume mixer: Lastshot's Instant replay, Snip, Viewer, Notes and Audio.", glowAt: [0.5, 0.5] });
  const t = f.t;
  const items = [["Game Bar", "replay", "Instant replay"], ["Snipping Tool", "snip", "Snip"], ["Photos", "viewer", "Viewer"], ["Media Player", "viewer", "Viewer"], ["Notepad", "notes", "Notes and text"], ["Volume mixer", "audio", "Audio"]];
  items.forEach(([old, m, name], i) => {
    const x = 40 + i * 256, y = 24, w = 240, cx = x + w / 2;
    f.add(f.rect(x, y, w, 232, 20, t.s1, `stroke="${t.line}"`));
    f.add(f.text(cx, y + 40, "instead of", { size: 17, fill: t.ink5, anchor: "middle" }));
    f.add(f.text(cx, y + 74, old, { size: 23, weight: 600, fill: t.ink3, anchor: "middle", max: 210 }));
    f.add(f.glyph("arrowDown", cx - 10, y + 88, 20, t.ink5));
    f.add(f.icon(m, cx - 32, y + 116, 64));
    f.add(f.text(cx, y + 210, name, { size: 21, weight: 600, anchor: "middle", max: 210 }));
  });
  return f;
};

FIGS.replay = (theme) => {
  const f = new Fig("replay", theme, 1600, 600, { title: "Instant replay keeps the last minute in memory; Alt+C saves it as a clip. Alt+R records until you stop.", glowAt: [0.6, 0.3] });
  const t = f.t;
  f.css = `@keyframes roll{to{transform:translateX(-672px)}}.roll{animation:roll 9s linear infinite}@keyframes press{0%,12%,22%,100%{transform:none}15%,18%{transform:translateY(4px)}}.press{animation:press 6s infinite}@keyframes card{0%,17%{opacity:0;transform:translateY(14px)}25%,86%{opacity:1;transform:none}95%,100%{opacity:0}}.card{animation:card 6s infinite}@keyframes blink{50%{opacity:.25}}.blink{animation:blink 1.2s ease-in-out infinite}`;
  const tx = 80, ty = 96, tw = 1440, th = 176;
  f.add(f.rect(tx, ty, tw, th, 20, t.s1, `stroke="${t.line}"`));
  const cp = f.id("c");
  f.defs.push(`<clipPath id="${cp}"><rect x="${tx + 1}" y="${ty + 1}" width="${tw - 2}" height="${th - 2}" rx="19"/></clipPath>`);
  let frames = "";
  const kinds = ["arena", "race", "arena", "city"];
  for (let i = 0; i < 14; i++) frames += f.scene(kinds[i % 4], 96 + i * 168, 120, 152, 128, 10);
  const fade = f.lin(t.s1, t.s1, { x2: 1, y2: 0, op1: 1, op2: 0 });
  f.add(`<g clip-path="url(#${cp})"><g class="roll">${frames}</g>${f.rect(tx, ty, 340, th, 0, `url(#${fade})`)}</g>`);
  f.add(f.rect(1500, 108, 4, 152, 2, t.acc));
  f.add(`<path d="M620 84V74H1502V84" fill="none" stroke="${t.acc}" stroke-width="3" stroke-linejoin="round"/>`);
  f.add(f.text(1061, 60, "the last minute, kept in memory", { size: 21, fill: t.ink3, anchor: "middle", max: 600 }));
  f.add(f.text(620, 304, "−1:00", { size: 19, mono: true, fill: t.ink5, anchor: "middle" }), f.text(1502, 304, "now", { size: 19, mono: true, fill: t.ink5, anchor: "middle" }));
  f.add(f.text(110, 304, "older frames are let go", { size: 18, fill: t.ink5, max: 380 }));
  // Alt+C -> a clip.
  const [ks] = f.keys(100, 370, ["Alt", "C"], 34);
  f.add(`<g class="press">${ks}</g>`, f.text(100, 486, "saves it as a clip", { size: 23, fill: t.ink3, max: 330 }));
  f.add(`<path d="M392 400h62M446 392l10 8-10 8" fill="none" stroke="${t.ink5}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>`);
  let card = f.panel(476, 350, 640, 176, { fill: t.pop });
  card += f.scene("arena", 496, 370, 240, 136, 10);
  card += `<circle cx="616" cy="438" r="24" fill="#000" opacity=".45"/>` + f.glyph("play", 604, 426, 24, "#fff", { fill: "#fff", sw: 1 });
  card += f.text(758, 408, "Arena 2026-12-12 21-04-17.mp4", { size: 19, weight: 600, max: 345 });
  card += f.text(758, 440, "1:00 · 1080p · 60 fps · 41 MB", { size: 18, fill: t.ink3, max: 345 });
  let px = 758;
  for (const [l, g, c] of [["Saved", "check", t.ok], ["Copy", "copy", null], ["Share", "share", null]]) {
    const [s, w] = f.pill(px, 464, l, { size: 16, h: 36, glyph: g, glyphColor: c ?? t.ink3, color: c ?? t.ink2 });
    card += s;
    px += w + 10;
  }
  f.add(`<g class="card">${card}</g>`);
  // Alt+R and the recording bar.
  f.add(f.panel(1168, 350, 352, 66, { fill: t.pop, r: 33 }));
  f.add(`<circle class="blink" cx="1204" cy="383" r="10" fill="#f0596f"/>`, f.text(1226, 392, "02:14", { size: 24, mono: true, weight: 600 }));
  f.add(f.rect(1320, 365, 1, 36, 0, t.line3));
  ["pause", "stop", "mic", "flag"].forEach((g, i) => f.add(f.glyph(g, 1340 + i * 44, 372, 22, t.ink2, g === "stop" ? { fill: t.ink2 } : {})));
  const [rk] = f.keys(1168, 446, ["Alt", "R"], 24);
  f.add(rk, f.text(1168, 530, "records until you stop", { size: 22, fill: t.ink3, max: 350 }));
  return f;
};

FIGS.hub = (theme) => {
  const f = new Fig("hub", theme, 1600, 860, { title: "The capture hub (Ctrl+Alt+S) over a game: screenshot, record, save the replay, copy text, pick a colour, draw; instant replay lengths, recent clips and quick settings. It never takes the focus from a full-screen game.", glow: "hub", glowAt: [0.5, 0.5] });
  const t = f.t;
  f.add(f.scene("arena", 40, 40, 1520, 780, 22), f.rect(40, 40, 1520, 780, 22, "#05060a", 'opacity=".42"'));
  // Capture.
  f.add(f.panel(100, 100, 580, 360));
  f.add(f.text(124, 142, "Capture", { size: 22, weight: 600 }), f.text(656, 142, "Ctrl+Alt+S", { size: 17, mono: true, fill: t.ink5, anchor: "end" }));
  const tiles = [["snip", "Screenshot", "S", "#2ec5de"], ["record", "Record area", "R", "#f0596f"], ["replay", "Save replay", "", "#8b9cf0"], ["T", "Copy text", "", t.ink2], ["dropper", "Pick colour", "", t.ink2], ["pen", "Draw", "", t.ink2]];
  tiles.forEach(([g, label, key, c], i) => {
    const x = 124 + (i % 3) * 180, y = 164 + Math.floor(i / 3) * 140;
    f.add(f.rect(x, y, 168, 124, 14, t.s2, `stroke="${t.line}"`), f.glyph(g, x + 18, y + 18, 34, c, { sw: 1.5 }), f.text(x + 18, y + 102, label, { size: 20, fill: t.ink2, max: 140 }));
    if (key) f.add(f.kbd(x + 130, y + 14, key, 15)[0]);
  });
  // Replay lengths.
  f.add(f.panel(100, 480, 580, 180));
  f.add(f.text(124, 522, "Instant replay", { size: 22, weight: 600 }), f.rect(612, 504, 48, 26, 13, t.acc), `<circle cx="647" cy="517" r="9" fill="#fff"/>`);
  ["0:30", "1:00", "2:00", "5:00"].forEach((l, i) => {
    const x = 124 + i * 135, on = i === 1;
    f.add(f.rect(x, 544, 124, 60, 12, on ? t.wash : t.s2, `stroke="${on ? t.acc : t.line}"`), f.text(x + 62, 582, l, { size: 22, mono: true, anchor: "middle", fill: on ? t.accFg : t.ink2 }));
  });
  f.add(f.text(124, 638, "Saves that much of what just happened", { size: 17, fill: t.ink4, max: 530 }));
  // Recent.
  f.add(f.panel(710, 100, 440, 560));
  f.add(f.text(734, 142, "Recent", { size: 22, weight: 600 }), f.rect(734, 160, 392, 40, 10, t.s2, `stroke="${t.line}"`), f.glyph("search", 748, 171, 18, t.ink5), f.text(776, 186, "Search", { size: 17, fill: t.ink5 }));
  const rec = [["arena", "Arena 21-04-17", "2 min ago · 41 MB", "1:00"], ["race", "Racer 20-51-08", "20 min ago · 19 MB", "0:30"], ["city", "Arena 21-02-55.png", "5 min ago · 2 MB", "PNG"]];
  rec.forEach(([sc, name, sub, badge], i) => {
    const y = 222 + i * 144;
    f.add(f.scene(sc, 734, y, 180, 112, 10));
    const bw = f.width(badge, 14, 400, true) + 14;
    f.add(f.rect(914 - bw - 6, y + 112 - 28, bw, 22, 6, "#000", 'opacity=".6"'), f.text(914 - 6 - bw / 2, y + 112 - 12, badge, { size: 14, mono: true, fill: "#fff", anchor: "middle" }));
    f.add(f.text(930, y + 30, name, { size: 18, weight: 600, max: 200 }), f.text(930, y + 56, sub, { size: 15, fill: t.ink4, max: 200 }));
    let px = 930;
    for (const l of ["Copy", "Pin"]) {
      const [s, w] = f.pill(px, y + 72, l, { size: 15, h: 32 });
      f.add(s);
      px += w + 8;
    }
  });
  // Quick settings.
  f.add(f.panel(1180, 100, 320, 330));
  f.add(f.text(1204, 142, "Quick settings", { size: 22, weight: 600, max: 270 }));
  [["Quality", "Balanced"], ["Frame rate", "60 fps"], ["Replay", "1:00"], ["Sound", "PC + mic"]].forEach(([k, v], i) => {
    const y = 170 + i * 62;
    f.add(f.text(1204, y + 30, k, { size: 18, fill: t.ink3, max: 120 }));
    const w = f.width(v, 17) + 28;
    f.add(f.rect(1476 - w, y + 6, w, 36, 10, t.s2, `stroke="${t.line}"`), f.text(1476 - w / 2, y + 30, v, { size: 17, anchor: "middle", fill: t.ink }));
  });
  f.add(f.panel(1180, 450, 320, 210));
  f.add(f.text(1204, 492, "Open", { size: 22, weight: 600 }));
  [["lastshot", "Home"], ["files", "Clips"], ["editor", "Editor"]].forEach(([m, l], i) => {
    const x = 1214 + i * 96;
    f.add(f.icon(m, x, 516, 56), f.text(x + 28, 600, l, { size: 15, fill: t.ink3, anchor: "middle" }));
  });
  // The pointer, and the line under it all.
  f.add(`<path d="M600 404v34l9-8 7 15 7-3-7-15h12z" fill="#fff" stroke="#111" stroke-width="2" stroke-linejoin="round"/>`);
  f.add(f.rect(390, 712, 820, 54, 27, "#000", 'opacity=".6"'), f.text(800, 746, "Over a full-screen game it never takes the focus · Esc closes", { size: 20, fill: "#fff", anchor: "middle", max: 790 }));
  return f;
};

FIGS.snip = (theme) => {
  const f = new Fig("snip", theme, 1600, 860, { title: "Snip: drag an area, mark it up, black out e-mail addresses and numbers, copy the text in it or a colour, pin it on top.", glow: "snip", glowAt: [0.4, 0.4] });
  const t = f.t;
  f.add(f.scene("desk", 40, 40, 1520, 780, 22));
  // Some app window under the snip.
  f.add(f.panel(200, 140, 980, 600, { fill: t.s1, r: 14 }));
  f.add(`<path d="M214 140.5H1166a13.5 13.5 0 0 1 13.5 13.5V184H200.5V154A13.5 13.5 0 0 1 214 140.5z" fill="${t.chrome}"/>`, f.skel(224, 156, 160, 12, t.line3));
  f.add(f.skel(260, 214, 280, 20, t.ink5));
  [330, 300, 320, 250].forEach((w, i) => f.add(f.skel(260, 256 + i * 32, w, 12)));
  f.add(f.text(260, 412, "Contact:", { size: 21, fill: t.ink2 }), f.rect(352, 392, 230, 28, 4, "#0b0b0f"));
  [310, 280, 320, 200, 290].forEach((w, i) => f.add(f.skel(260, 476 + i * 32, w, 12)));
  f.add(f.scene("sunset", 640, 210, 500, 290, 10), f.skel(640, 524, 300, 12), f.skel(640, 556, 240, 12));
  // The marks.
  f.add(f.rect(254, 282, 318, 28, 4, "#ffd84d", 'opacity=".45"'));
  f.add(`<path d="M700 560 C760 520 800 470 846 432" fill="none" stroke="#ff5c5c" stroke-width="7" stroke-linecap="round"/><path d="M826 426l26-2-6 25" fill="none" stroke="#ff5c5c" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/>`);
  f.add(f.rect(870, 250, 220, 150, 8, "none", 'stroke="#ff5c5c" stroke-width="5"'));
  // Dim outside the area.
  const sx = 240, sy = 176, sw = 880, sh = 404;
  f.add(`<path d="M40 62a22 22 0 0 1 22-22H1538a22 22 0 0 1 22 22V798a22 22 0 0 1-22 22H62a22 22 0 0 1-22-22zM${sx} ${sy}v${sh}h${sw}v-${sh}z" fill="#000" fill-rule="evenodd" opacity=".48"/>`);
  f.add(f.rect(sx, sy, sw, sh, 0, "none", 'stroke="#fff" stroke-width="2"'));
  for (const [hx, hy] of [[sx, sy], [sx + sw / 2, sy], [sx + sw, sy], [sx, sy + sh / 2], [sx + sw, sy + sh / 2], [sx, sy + sh], [sx + sw / 2, sy + sh], [sx + sw, sy + sh]]) f.add(f.rect(hx - 6, hy - 6, 12, 12, 2, "#fff", 'stroke="#0b0b0f" stroke-width="1.5"'));
  f.add(f.rect(sx, sy - 40, 130, 30, 8, "#000", 'opacity=".65"'), f.text(sx + 65, sy - 19, "880 × 404", { size: 16, mono: true, fill: "#fff", anchor: "middle" }));
  f.add(f.rect(352, 428, 166, 32, 16, t.pop, `stroke="${t.line2}"`), f.glyph("shield", 364, 436, 16, t.ok), f.text(386, 449, "e-mail hidden", { size: 15, fill: t.ink2, max: 126 }));
  // The snip bar.
  f.add(f.panel(420, 62, 760, 62, { fill: t.pop, r: 31 }));
  f.add(f.rect(432, 72, 150, 42, 21, t.acc), f.text(507, 99, "Screenshot", { size: 17, weight: 600, fill: "#fff", anchor: "middle" }), f.text(632, 99, "Record", { size: 17, fill: t.ink3, anchor: "middle" }));
  f.add(f.rect(690, 78, 1, 30, 0, t.line3));
  ["snip", "window", "screen", "T", "dropper", "clock", "scroll", "pin"].forEach((g, i) => {
    const x = 712 + i * 56;
    if (!i) f.add(f.rect(x - 8, 75, 40, 36, 10, t.wash));
    f.add(f.glyph(g, x, 81, 24, i ? t.ink2 : t.accFg, { sw: 1.4 }));
  });
  // What you get.
  f.add(f.panel(1190, 180, 330, 150, { fill: t.pop }));
  f.add(f.glyph("T", 1212, 202, 20, t.accFg, { sw: 1.6 }), f.text(1242, 218, "Text copied", { size: 19, weight: 600 }));
  f.add(f.text(1212, 260, "Meet at 9:30 in room B.", { size: 19, fill: t.ink2, max: 290 }), f.text(1212, 290, "Bring the new build.", { size: 19, fill: t.ink2, max: 290 }), f.text(1212, 316, "Copied from the screen", { size: 14, fill: t.ink5 }));
  f.add(f.panel(1190, 350, 330, 100, { fill: t.pop }));
  f.add(f.rect(1212, 374, 52, 52, 12, "#5D72DB"), f.text(1282, 400, "#5D72DB", { size: 22, mono: true, weight: 600 }), f.text(1282, 424, "colour copied", { size: 15, fill: t.ink4 }));
  f.add(f.panel(1190, 470, 330, 230, { fill: t.pop }));
  f.add(f.glyph("pin", 1212, 490, 20, t.accFg), f.text(1242, 506, "Pinned on top", { size: 19, weight: 600 }));
  f.add(f.scene("sunset", 1212, 526, 286, 150, 10));
  f.add(`<path d="M1110 570h20M1120 560v20" stroke="#fff" stroke-width="2.5" stroke-linecap="round"/>`);
  return f;
};

FIGS.viewer = (theme) => {
  const f = new Fig("viewer", theme, 1600, 1040, { title: "The Viewer: a clip playing frame by frame with its waveform and A–B loop, the folder's files listed beside it, and tabs for a picture, a song, a text file and a PDF.", glow: "viewer", glowAt: [0.45, 0.35] });
  const t = f.t;
  const X = 60, Y = 40, W = 1480, H = 760;
  f.add(f.win(X, Y, W, H, [{ icon: "viewer", label: "Arena 21-04-17.mp4", active: true }, { icon: "picture", label: "sunset.png" }, { icon: "sound", label: "night-drive.flac" }, { icon: "text", label: "patch-notes.txt" }, { icon: "pdf", label: "manual.pdf" }]));
  // Toolbar.
  f.add(f.glyph("back", 80, 108, 18, t.ink3), f.text(102, 123, "Files", { size: 18, fill: t.ink3 }));
  f.add(f.text(176, 123, "Arena 21-04-17.mp4", { size: 19, weight: 600, max: 220 }), f.text(404, 123, "1920×1080 · 60 fps · 41 MB", { size: 15, mono: true, fill: t.ink5 }));
  f.add(f.glyph("star", 1178, 106, 20, t.warn, { fill: t.warn }));
  const [d1] = f.pill(1218, 98, "Copy for Discord", { size: 16, h: 36, glyph: "share" });
  f.add(d1, f.rect(1422, 98, 96, 36, 10, t.acc), f.glyph("copy", 1436, 108, 16, "#fff"), f.text(1460, 122, "Copy", { size: 16, weight: 600, fill: "#fff" }));
  f.add(f.rect(X + 1, 146, W - 2, 1, 0, t.line));
  // Picture.
  f.add(f.rect(X + 1, 147, 1079, 540, 0, t.video));
  f.add(f.scene("arena", 138, 157, 924, 520));
  f.add(f.rect(150, 169, 96, 30, 8, "#000", 'opacity=".55"'), f.text(198, 189, "frame 2,497", { size: 14, mono: true, fill: "#fff", anchor: "middle" }));
  // Transport.
  f.add(f.rect(520, 696, 300, 44, 6, t.acc, 'opacity=".16"'));
  f.add(f.wave(84, 698, 1036, 40, 170, 7, t.accFg, t.ink5, 760));
  f.add(f.rect(759, 690, 3, 56, 1.5, t.ink));
  f.add(f.text(524, 692, "A", { size: 13, weight: 700, fill: t.accFg }), f.text(808, 692, "B", { size: 13, weight: 700, fill: t.accFg }));
  const cy = 752;
  f.add(f.glyph("prev", 84, cy + 8, 20, t.ink2), f.glyph("play", 120, cy + 6, 24, t.ink, { fill: t.ink, sw: 1 }), f.glyph("next", 160, cy + 8, 20, t.ink2), f.glyph("stepB", 204, cy + 8, 20, t.ink2), f.glyph("stepF", 232, cy + 8, 20, t.ink2));
  f.add(f.text(276, cy + 24, "0:41.620 / 1:00.000", { size: 17, mono: true, fill: t.ink2 }));
  let px = 520;
  for (const l of ["[ I   O ]", "A–B", "1×", "CC"]) {
    const [s, w] = f.pill(px, cy + 2, l, { size: 15, h: 32, mono: true, fill: "none", stroke: false, color: l === "A–B" ? t.accFg : t.ink3 });
    f.add(s);
    px += w + 4;
  }
  f.add(f.glyph("speaker", 940, cy + 8, 20, t.ink2), f.rect(972, cy + 16, 120, 4, 2, t.line3), f.rect(972, cy + 16, 84, 4, 2, t.acc), `<circle cx="1056" cy="${cy + 18}" r="7" fill="${t.ink}"/>`);
  // Side list.
  f.add(f.rect(1140, 147, 399, 652, 0, t.s1), f.rect(1140, 147, 1, 652, 0, t.line));
  f.add(f.glyph("folder", 1160, 166, 18, t.ink3), f.text(1186, 181, "Arena", { size: 18, weight: 600 }), f.text(1250, 181, "plays in this order", { size: 15, fill: t.ink5 }));
  f.add(f.rect(1160, 198, 360, 36, 10, t.s2, `stroke="${t.line}"`), f.glyph("search", 1172, 208, 16, t.ink5), f.text(1198, 221, "Search", { size: 15, fill: t.ink5 }));
  f.add(f.text(1160, 262, "Name", { size: 14, fill: t.ink4 }), f.text(1520, 262, "Length", { size: 14, fill: t.ink4, anchor: "end" }));
  const rows = [["arena", "Arena 21-04-17", "Today · 41 MB", "1:00"], ["arena", "Arena 20-51-08", "Today · 19 MB", "0:30"], ["race", "Racer 19-12-44", "Yesterday · 40 MB", "1:00"], ["picture", "sunset.png", "4000×2250 · 6 MB", ""], ["sound", "night-drive.flac", "Song · 31 MB", "3:41"], ["text", "patch-notes.txt", "Text · 12 KB", ""], ["pdf", "manual.pdf", "PDF · 1.2 MB", ""], ["city", "Arena 18-30-02", "Mon · 82 MB", "2:00"]];
  rows.forEach(([k, name, sub, len], i) => {
    const y = 276 + i * 64;
    if (!i) f.add(f.rect(1150, y, 380, 60, 10, t.wash, `stroke="${t.acc}"`));
    if (SCENES[k]) f.add(f.scene(k, 1160, y + 8, 76, 44, 6));
    else f.add(f.rect(1160, y + 8, 76, 44, 6, t.s2), f.glyph(k, 1186, y + 18, 24, t.ink3));
    f.add(f.text(1250, y + 28, name, { size: 16, weight: 600, fill: i ? t.ink2 : t.ink, max: 200 }), f.text(1250, y + 49, sub, { size: 13, fill: t.ink5, max: 200 }));
    if (len) f.add(f.text(1520, y + 36, len, { size: 15, mono: true, fill: t.ink3, anchor: "end" }));
  });
  // What else it opens.
  const cards = [["picture", "Pictures", "Zoom to single pixels,", "compare, pick colours"], ["sound", "Sound", "Waveform, EQ,", "playlists, shuffle"], ["text", "Text and PDF", "Line numbers, find,", "edit and save"]];
  cards.forEach(([k, title, l1, l2], i) => {
    const x = 60 + i * 501, y = 830;
    f.add(f.panel(x, y, 477, 180));
    if (k === "picture") {
      const pal = ["#3b2f7a", "#5a3d8a", "#7b4a93", "#c0598a", "#e07a86", "#ffb36b", "#ffe3a3"];
      for (let r = 0; r < 6; r++) for (let c = 0; c < 8; c++) f.add(f.rect(x + 24 + c * 20, y + 30 + r * 20, 19, 19, 0, pal[Math.min(6, Math.max(0, Math.round(c * 0.5 + r * 0.6 - 0.5)))]));
      f.add(f.rect(x + 24 + 3 * 20, y + 30 + 2 * 20, 19, 19, 0, "none", `stroke="#fff" stroke-width="2"`), f.text(x + 24, y + 166, "6400 %", { size: 14, mono: true, fill: t.ink4 }));
    } else if (k === "sound") {
      f.add(f.wave(x + 24, y + 40, 160, 90, 34, 3, MODS.audio.from, MODS.audio.from, Infinity, 3), f.text(x + 24, y + 166, "3:41", { size: 14, mono: true, fill: t.ink4 }));
    } else {
      for (let r = 0; r < 6; r++) f.add(f.text(x + 40, y + 50 + r * 20, String(r + 1), { size: 13, mono: true, fill: t.ink5, anchor: "end" }), f.skel(x + 54, y + 41 + r * 20, [120, 90, 136, 70, 110, 96][r], 9, r === 2 ? t.accFg : t.skel));
    }
    f.add(f.icon(k === "picture" ? "viewer" : k === "sound" ? "audio" : "text", x + 212, y + 28, 44), f.text(x + 268, y + 60, title, { size: 22, weight: 600, max: 190 }));
    f.add(f.text(x + 212, y + 112, l1, { size: 18, fill: t.ink3, max: 245 }), f.text(x + 212, y + 140, l2, { size: 18, fill: t.ink3, max: 245 }));
  });
  return f;
};

FIGS.files = (theme) => {
  const f = new Fig("files", theme, 1600, 820, { title: "Files: your clips in a folder per game, Recent and Starred, any folder on the PC, grid or details, several selected at once.", glow: "files", glowAt: [0.55, 0.4] });
  const t = f.t;
  f.add(f.win(60, 40, 1480, 740, [{ icon: "folder", label: "Arena", active: true }, { icon: "folder", label: "This PC" }, { icon: "clips", label: "Recent" }]));
  // Toolbar.
  ["back", "fwd", "up"].forEach((g, i) => f.add(f.glyph(g, 82 + i * 36, 108, 20, i === 1 ? t.ink5 : t.ink3)));
  f.add(f.rect(200, 100, 800, 38, 10, t.s2, `stroke="${t.line}"`), f.glyph("folder", 214, 110, 18, MODS.files.from));
  f.add(f.text(242, 125, "Videos   ›   Lastshot   ›   Arena", { size: 17, fill: t.ink2, max: 700 }));
  f.add(f.rect(1016, 100, 360, 38, 10, t.s2, `stroke="${t.line}"`), f.glyph("search", 1030, 110, 18, t.ink5), f.text(1058, 125, "Search this folder", { size: 16, fill: t.ink5 }));
  f.add(f.glyph("list", 1404, 110, 18, t.ink4), f.rect(1436, 100, 38, 38, 10, t.wash), f.glyph("grid", 1446, 110, 18, t.accFg), f.glyph("star", 1490, 110, 18, t.ink4));
  f.add(f.rect(61, 152, 1478, 1, 0, t.line));
  // Sidebar.
  f.add(f.rect(61, 153, 299, 626, 0, t.s3), f.rect(360, 153, 1, 626, 0, t.line));
  const side = [["clock", "Recent"], ["clips", "All clips"], ["star", "Starred"], ["", "GAMES"], ["folder", "Arena", "24", true], ["folder", "Racer", "9"], ["folder", "Sandbox", "13"], ["", "THIS PC"]];
  side.forEach(([g, l, count, on], i) => {
    const y = 172 + i * 42 + (i > 3 ? 4 : 0) + (i > 7 ? 4 : 0);
    if (!g) return f.add(f.text(84, y + 24, l, { size: 13, weight: 600, fill: t.ink5, ls: 1.2 }));
    if (on) f.add(f.rect(72, y, 276, 36, 9, t.wash));
    f.add(f.glyph(g, 86, y + 9, 18, g === "folder" ? MODS.files.from : t.ink3), f.text(116, y + 24, l, { size: 17, fill: on ? t.ink : t.ink2 }));
    if (count) f.add(f.text(336, y + 24, count, { size: 15, fill: t.ink5, anchor: "end" }));
  });
  [["C:", "212 GB free", 46, 118], ["D:", "1.4 TB free", 20, 60]].forEach(([d, free, a, b], i) => {
    const y = 520 + i * 72;
    f.add(f.text(86, y, d, { size: 17, weight: 600, fill: t.ink2 }), f.text(118, y, free, { size: 15, fill: t.ink4 }));
    f.add(f.rect(86, y + 14, 250, 8, 4, t.line), f.rect(86, y + 14, a + b, 8, 4, t.ink5), f.rect(86, y + 14, a, 8, 4, t.acc));
  });
  f.add(f.text(86, 650, "clips", { size: 13, fill: t.accFg }), f.text(126, 650, "other files", { size: 13, fill: t.ink4 }), f.text(210, 650, "free", { size: 13, fill: t.ink5 }));
  // Grid.
  f.add(f.text(392, 196, "Arena", { size: 26, weight: 600 }), f.text(480, 196, "24 items · 1.2 GB", { size: 16, fill: t.ink5 }));
  const [srt] = f.pill(1360, 172, "Newest first", { size: 15, h: 34, glyph: "down" });
  f.add(srt);
  const items = [["arena", "Arena 21-04-17", "Today 21:04 · 41 MB", "1:00", true, true], ["arena", "Arena 20-51-08", "Today 20:51 · 19 MB", "0:30", false, true], ["race", "Racer 19-12-44", "Today 19:12 · 40 MB", "1:00"], ["sunset", "Arena 21-02-55.png", "Today 21:02 · 2 MB", "PNG"], ["city", "Arena 18-30-02", "Mon 18:30 · 82 MB", "2:00", true], ["arena", "Arena 17-45-10", "Mon 17:45 · 40 MB", "1:00"], ["race", "Racer 22-10-37", "Sun 22:10 · 31 MB", "0:45"], ["desk", "Desktop 14-02-11", "Sun 14:02 · 210 MB", "12:30"]];
  items.forEach(([sc, name, sub, badge, star, sel], i) => {
    const x = 392 + (i % 4) * 282, y = 218 + Math.floor(i / 4) * 254, w = 262, h = 148;
    f.add(f.scene(sc, x, y, w, h, 12));
    if (sel) f.add(f.rect(x - 3, y - 3, w + 6, h + 6, 14, "none", `stroke="${t.acc}" stroke-width="3"`), `<circle cx="${x + 20}" cy="${y + 20}" r="12" fill="${t.acc}"/>`, f.glyph("check", x + 12, y + 12, 16, "#fff", { sw: 2.2 }));
    if (star) f.add(f.glyph("star", x + w - 30, y + 10, 20, "#f5c518", { fill: "#f5c518", sw: 1 }));
    const bw = f.width(badge, 14, 400, true) + 14;
    f.add(f.rect(x + w - bw - 8, y + h - 30, bw, 22, 6, "#000", 'opacity=".62"'), f.text(x + w - 8 - bw / 2, y + h - 14, badge, { size: 14, mono: true, fill: "#fff", anchor: "middle" }));
    f.add(f.text(x + 2, y + h + 30, name, { size: 17, weight: 600, fill: t.ink2, max: w }), f.text(x + 2, y + h + 54, sub, { size: 14, fill: t.ink5, max: w }));
  });
  f.add(f.rect(361, 740, 1178, 1, 0, t.line), f.text(392, 766, "8 items · 2 selected · 60 MB", { size: 15, fill: t.ink4 }));
  return f;
};

FIGS.editor = (theme) => {
  const f = new Fig("editor", theme, 1600, 860, { title: "The Editor: a video, a text and a sound track on a timeline, a caption on the preview, and an export that fits a size you choose.", glow: "editor", glowAt: [0.5, 0.4] });
  const t = f.t;
  f.add(f.win(60, 40, 1480, 780, [{ icon: "editor", label: "Montage", active: true }, { icon: "viewer", label: "Arena 21-04-17.mp4" }]));
  // Media.
  f.add(f.rect(61, 93, 299, 432, 0, t.s3), f.rect(360, 93, 1, 432, 0, t.line));
  f.add(f.text(84, 128, "Media", { size: 18, weight: 600 }));
  [["arena", "Arena 1"], ["race", "Racer"], ["arena", "Arena 2"], ["city", "Arena 3"]].forEach(([sc, l], i) => {
    const x = 84 + (i % 2) * 136, y = 146 + Math.floor(i / 2) * 116;
    f.add(f.scene(sc, x, y, 124, 70, 8), f.text(x, y + 92, l, { size: 14, fill: t.ink3 }));
  });
  f.add(f.rect(84, 378, 124, 70, 8, t.s2), f.glyph("sound", 132, 399, 28, MODS.audio.from), f.text(84, 470, "music.mp3", { size: 14, fill: t.ink3 }));
  f.add(f.rect(220, 378, 124, 70, 8, t.s2), f.glyph("picture", 268, 399, 28, MODS.viewer.from), f.text(220, 470, "logo.png", { size: 14, fill: t.ink3 }));
  // Preview.
  f.add(f.rect(361, 93, 819, 432, 0, t.video));
  f.add(f.scene("arena", 410, 104, 720, 405));
  f.add(`<text x="770" y="470" font-size="58" font-weight="800" text-anchor="middle" fill="#fff" stroke="#000" stroke-width="8" paint-order="stroke" stroke-linejoin="round">NO WAY.</text>`);
  f.add(f.rect(770 - 130, 402, 260, 90, 4, "none", `stroke="${MODS.editor.from}" stroke-width="2" stroke-dasharray="6 5"`));
  // Inspector.
  f.add(f.rect(1180, 93, 1, 432, 0, t.line), f.rect(1181, 93, 358, 432, 0, t.s3));
  f.add(f.text(1204, 128, "Caption", { size: 18, weight: 600 }));
  [["#fff", "#000", "none"], ["#111", "#ffd84d", "fill"], ["#fff", "#000", "box"]].forEach(([c, bg, k], i) => {
    const x = 1204 + i * 104, on = i === 0;
    f.add(f.rect(x, 146, 92, 56, 10, k === "fill" ? bg : k === "box" ? "#000" : t.video, `stroke="${on ? t.acc : t.line}" stroke-width="${on ? 2 : 1}"`));
    f.add(`<text x="${x + 46}" y="183" font-size="24" font-weight="800" text-anchor="middle" fill="${c}"${k === "none" ? ' stroke="#000" stroke-width="4" paint-order="stroke"' : ""}>Aa</text>`);
  });
  f.add(f.text(1204, 236, "Size", { size: 15, fill: t.ink4 }), f.rect(1260, 228, 250, 4, 2, t.line3), f.rect(1260, 228, 160, 4, 2, t.acc), `<circle cx="1420" cy="230" r="8" fill="${t.ink}"/>`);
  ["#ffffff", "#ffd84d", "#ff5c5c", "#5fd3a0", "#a3b4ff"].forEach((c, i) => f.add(f.rect(1204 + i * 44, 254, 32, 32, 8, c, `stroke="${t.line3}"`)));
  f.add(f.rect(1204, 312, 312, 1, 0, t.line));
  f.add(f.text(1204, 346, "Export", { size: 18, weight: 600 }));
  f.add(f.text(1204, 378, "1080p · 60 fps · MP4", { size: 16, fill: t.ink3 }));
  const [fit] = f.pill(1204, 394, "Fit to 20 MB", { size: 15, h: 32, fill: t.wash, stroke: t.acc, color: t.accFg });
  const [g9] = f.pill(1336, 394, "9:16", { size: 15, h: 32 });
  f.add(fit, g9, f.rect(1204, 450, 312, 46, 12, t.acc), f.text(1360, 480, "Export video", { size: 17, weight: 600, fill: "#fff", anchor: "middle" }));
  // Tools row.
  f.add(f.rect(61, 525, 1478, 1, 0, t.line));
  f.add(f.glyph("split", 84, 540, 20, t.ink3), f.glyph("undo", 120, 540, 20, t.ink3), f.glyph("play", 740, 538, 24, t.ink, { fill: t.ink, sw: 1 }), f.text(778, 556, "0:07.20 / 0:24.00", { size: 16, mono: true, fill: t.ink3 }));
  // Timeline.
  const T0 = 190, T1 = 1516, sec = (T1 - T0) / 24;
  for (let s = 0; s <= 24; s++) {
    const x = T0 + s * sec;
    f.add(f.rect(x, 588, 1, s % 5 ? 6 : 12, 0, t.line3));
    if (s % 5 === 0) f.add(f.text(x + 4, 586, `0:${String(s).padStart(2, "0")}`, { size: 13, mono: true, fill: t.ink5 }));
  }
  [["viewer", "Video", 612], ["T", "Text", 686], ["sound", "Sound", 744]].forEach(([g, l, y]) => f.add(f.glyph(g, 84, y + 12, 16, t.ink4), f.text(108, y + 26, l, { size: 15, fill: t.ink3 })));
  const blocks = [[T0, T0 + 7.5 * sec, "arena"], [T0 + 7.6 * sec, T0 + 13.8 * sec, "race"], [T0 + 13.9 * sec, T0 + 22 * sec, "arena"]];
  for (const [a, b, sc] of blocks) {
    const cp = f.id("c");
    f.defs.push(`<clipPath id="${cp}"><rect x="${r1(a)}" y="612" width="${r1(b - a)}" height="62" rx="8"/></clipPath>`);
    let strip = "";
    for (let x = a; x < b; x += 110) strip += f.scene(sc, x, 612, 110, 62);
    f.add(`<g clip-path="url(#${cp})">${strip}</g>`, f.rect(a, 612, b - a, 62, 8, "none", `stroke="${t.line3}" stroke-width="1.5"`));
  }
  f.add(f.rect(T0 + 8 * sec, 686, 4.5 * sec, 44, 8, MODS.editor.from, 'opacity=".9"'), f.text(T0 + 8 * sec + 14, 714, "NO WAY.", { size: 15, weight: 700, fill: "#fff" }));
  f.add(f.rect(T0 + 16 * sec, 686, 3.5 * sec, 44, 8, MODS.viewer.from, 'opacity=".9"'), f.text(T0 + 16 * sec + 14, 714, "logo.png", { size: 15, fill: "#fff" }));
  f.add(f.rect(T0, 744, 22 * sec, 48, 8, MODS.audio.from, 'opacity=".2"'), f.wave(T0 + 6, 748, 22 * sec - 12, 40, 150, 11, MODS.audio.from, MODS.audio.from, Infinity, 3));
  const ph = T0 + 7.2 * sec;
  f.add(f.rect(ph - 1, 592, 2.5, 204, 1, t.danger), `<path d="M${r1(ph - 8)} 580h17l-8.5 11z" fill="${t.danger}"/>`);
  return f;
};

FIGS.audio = (theme) => {
  const f = new Fig("audio", theme, 1600, 780, { title: "Audio: where your sound plays and which microphone, each app's volume and output, and the guard that puts your devices back when Windows moves them.", glow: "audio", glowAt: [0.5, 0.35] });
  const t = f.t;
  f.add(f.win(60, 40, 1480, 700, [{ icon: "audio", label: "Audio", active: true }]));
  const meter = (x, y, w, v) => {
    const g = f.lin("#5fd3a0", "#f0b860", { x2: 1, y2: 0 });
    return f.rect(x, y, w, 8, 4, t.line) + f.rect(x, y, w * v, 8, 4, `url(#${g})`);
  };
  [["speaker", "Plays on", "Headphones", 0.72, 84], ["mic", "Microphone", "USB microphone", 0.42, 808]].forEach(([g, k, v, m, x]) => {
    f.add(f.rect(x, 112, 708, 104, 16, t.s1, `stroke="${t.line}"`), f.rect(x + 22, 136, 56, 56, 14, t.wash), f.glyph(g, x + 36, 150, 28, t.accFg));
    f.add(f.text(x + 98, 152, k, { size: 16, fill: t.ink4 }), f.text(x + 98, 184, v, { size: 23, weight: 600, max: 300 }), f.glyph("down", x + 98 + f.width(v, 23, 600) + 10, 168, 18, t.ink4));
    f.add(meter(x + 470, 160, 200, m));
  });
  f.add(f.text(84, 262, "Apps playing sound", { size: 19, weight: 600 }), f.text(520, 262, "Plays on", { size: 15, fill: t.ink5 }), f.text(860, 262, "Volume", { size: 15, fill: t.ink5 }));
  const apps = [["gamepad", "Arena", "game", "Headphones", 1, 0.8, "#ef8556"], ["chat", "Voice chat", "calls", "Headphones", 0.8, 0.5, "#7f87f2"], ["globe", "Browser", "video", "Speakers", 0.6, 0.3, "#58a6f2"], ["note", "Music", "songs", "Speakers", 0.35, 0, "#ea6f9e", true], ["lastshot", "Lastshot", "this app", "Headphones", 0.7, 0.15]];
  apps.forEach(([g, name, sub, out, vol, lvl, col, muted], i) => {
    const y = 278 + i * 74;
    f.add(f.rect(84, y, 1432, 64, 12, t.s1, `stroke="${t.line}"`));
    if (g === "lastshot") f.add(f.icon("lastshot", 100, y + 10, 44));
    else f.add(f.rect(104, y + 12, 40, 40, 11, col), f.glyph(g, 114, y + 22, 20, "#fff", { sw: 1.6 }));
    f.add(f.text(160, y + 30, name, { size: 18, weight: 600 }), f.text(160, y + 51, sub, { size: 14, fill: t.ink5 }));
    f.add(f.rect(520, y + 14, 240, 36, 10, t.s2, `stroke="${t.line}"`), f.glyph("speaker", 532, y + 23, 18, t.ink4), f.text(558, y + 38, out, { size: 16, fill: t.ink2 }), f.glyph("down", 734, y + 24, 16, t.ink5));
    f.add(f.rect(860, y + 30, 400, 5, 2.5, t.line3), f.rect(860, y + 30, 400 * vol, 5, 2.5, muted ? t.ink5 : t.acc), `<circle cx="${r1(860 + 400 * vol)}" cy="${y + 32.5}" r="9" fill="${t.pop}" stroke="${muted ? t.ink5 : t.acc}" stroke-width="2.5"/>`);
    f.add(f.text(1300, y + 38, `${Math.round(vol * 100)} %`, { size: 15, mono: true, fill: t.ink3, anchor: "end" }));
    f.add(meter(1324, y + 28, 120, lvl), f.glyph(muted ? "muted" : "speaker", 1468, y + 22, 20, muted ? t.danger : t.ink3));
  });
  f.add(f.rect(84, 654, 1432, 62, 12, t.ok, 'opacity=".1"'), f.rect(84, 654, 1432, 62, 12, "none", `stroke="${t.ok}" stroke-opacity=".4"`));
  f.add(f.glyph("shield", 104, 674, 22, t.ok, { sw: 1.6 }), f.text(140, 692, "Windows switched your sound to Speakers. Lastshot put Headphones back.", { size: 18, fill: t.ink2, max: 1200 }), f.text(1496, 692, "Undo", { size: 17, weight: 600, fill: t.accFg, anchor: "end" }));
  return f;
};

FIGS.notes = (theme) => {
  const f = new Fig("notes", theme, 1600, 800, { title: "Notes: a page for each play session with its clips, time stamps that open the clip at that moment, and to-dos. Plain Markdown files.", glow: "notes", glowAt: [0.5, 0.35] });
  const t = f.t;
  f.add(f.win(60, 40, 1480, 720, [{ icon: "notes", label: "Arena · 12 Dec", active: true }, { icon: "notes", label: "Ideas" }]));
  f.add(f.rect(61, 93, 319, 666, 0, t.s3), f.rect(380, 93, 1, 666, 0, t.line));
  f.add(f.rect(80, 110, 282, 36, 10, t.s2, `stroke="${t.line}"`), f.glyph("search", 92, 120, 16, t.ink5), f.text(118, 133, "Search notes", { size: 15, fill: t.ink5 }));
  const tree = [["", "PINNED"], ["notes", "To do"], ["", "SESSIONS"], ["notes", "Arena · 12 Dec", true], ["notes", "Arena · 11 Dec"], ["notes", "Racer · 9 Dec"], ["", "NOTES"], ["notes", "Ideas"], ["notes", "Settings I like"]];
  tree.forEach(([g, l, on], i) => {
    const y = 166 + i * 40;
    if (!g) return f.add(f.text(92, y + 24, l, { size: 13, weight: 600, fill: t.ink5, ls: 1.2 }));
    if (on) f.add(f.rect(80, y, 282, 36, 9, t.wash));
    f.add(f.glyph(g, 94, y + 9, 18, on ? t.accFg : t.ink4), f.text(122, y + 24, l, { size: 16, fill: on ? t.ink : t.ink2 }));
  });
  let tx = 92;
  for (const tag of ["#clutch", "#setup"]) {
    const [s, w] = f.pill(tx, 700, tag, { size: 14, h: 30 });
    f.add(s);
    tx += w + 8;
  }
  // The page.
  f.add(f.text(424, 158, "Arena · Friday 12 December", { size: 36, weight: 700, max: 680 }), f.text(424, 192, "3 clips · 2 marks · played 1:12", { size: 17, fill: t.ink5 }));
  f.add(f.text(424, 246, "Clips", { size: 23, weight: 600 }));
  [["arena", "Arena 21-04-17", "1:00"], ["race", "Arena 20-51-08", "0:30"], ["city", "Arena 20-12-30", "5:00"]].forEach(([sc, n, len], i) => {
    const x = 424 + i * 226, y = 264;
    f.add(f.rect(x, y, 212, 172, 12, t.s1, `stroke="${t.line}"`), f.scene(sc, x + 6, y + 6, 200, 112, 8));
    f.add(f.rect(x + 160, y + 92, 40, 20, 5, "#000", 'opacity=".6"'), f.text(x + 180, y + 107, len, { size: 13, mono: true, fill: "#fff", anchor: "middle" }));
    f.add(f.text(x + 12, y + 146, n, { size: 15, weight: 600, fill: t.ink2, max: 190 }), f.text(x + 12, y + 164, "clip · heals when moved", { size: 12, fill: t.ink5 }));
  });
  f.add(f.text(424, 486, "Moments", { size: 23, weight: 600 }));
  [["1:42", "clutch on B, send it to the team"], ["4:05", "ace, but the crosshair was off"]].forEach(([tm, l], i) => {
    const y = 504 + i * 46;
    f.add(f.rect(424, y, 62, 32, 8, t.wash, `stroke="${t.acc}" stroke-opacity=".5"`), f.text(455, y + 22, tm, { size: 15, mono: true, weight: 600, fill: t.accFg, anchor: "middle" }), f.text(500, y + 23, l, { size: 18, fill: t.ink2, max: 600 }));
  });
  f.add(f.text(424, 628, "To do", { size: 23, weight: 600 }));
  f.add(f.rect(424, 648, 22, 22, 6, t.acc), f.glyph("check", 427, 651, 16, "#fff", { sw: 2.2 }), f.text(460, 666, "Lower the sensitivity a little", { size: 18, fill: t.ink4 }), f.rect(460, 660, f.width("Lower the sensitivity a little", 18), 1.5, 0, t.ink4));
  f.add(f.rect(424, 690, 22, 22, 6, "none", `stroke="${t.line3}" stroke-width="2"`), f.text(460, 708, "Upload the ace", { size: 18, fill: t.ink2 }));
  const [tg] = f.pill(600, 688, "#clutch", { size: 14, h: 28, fill: t.wash, stroke: false, color: t.accFg });
  f.add(tg);
  // The clip at 1:42.
  f.add(f.panel(1150, 120, 368, 300, { fill: t.s1 }));
  f.add(f.text(1172, 156, "Opens at 1:42", { size: 18, weight: 600 }));
  f.add(f.scene("city", 1172, 174, 324, 182, 10), `<circle cx="1334" cy="265" r="26" fill="#000" opacity=".45"/>`, f.glyph("play", 1321, 252, 26, "#fff", { fill: "#fff", sw: 1 }));
  f.add(f.rect(1172, 376, 324, 5, 2.5, t.line3), f.rect(1172, 376, 110, 5, 2.5, t.acc), `<circle cx="1282" cy="378.5" r="7" fill="${t.ink}"/>`, f.text(1172, 404, "1:42 / 5:00", { size: 14, mono: true, fill: t.ink4 }));
  f.add(f.panel(1150, 440, 368, 196, { fill: t.s1 }));
  f.add(f.text(1172, 476, "Outline", { size: 18, weight: 600 }));
  ["Clips", "Moments", "To do"].forEach((l, i) => f.add(f.rect(1172, 494 + i * 40, 3, 26, 1.5, i === 1 ? t.acc : t.line3), f.text(1188, 513 + i * 40, l, { size: 16, fill: i === 1 ? t.ink : t.ink3 })));
  f.add(f.glyph("file", 1150, 660, 18, t.ink5), f.text(1176, 675, "Arena 2026-12-12.md · plain Markdown", { size: 15, fill: t.ink5, max: 360 }));
  return f;
};

FIGS.discord = (theme) => {
  const f = new Fig("discord", theme, 1600, 600, { title: "Share: Copy for Discord shrinks a clip under the upload limit, then Ctrl+V in any chat; send it to your channels; your Discord status shows the game you are clipping.", glow: "share", glowAt: [0.5, 0.45] });
  const t = f.t;
  // Share menu.
  f.add(f.panel(60, 60, 460, 480));
  f.add(f.glyph("share", 84, 88, 20, t.accFg), f.text(114, 104, "Share", { size: 20, weight: 600 }));
  const rows = [["copy", "Copy for Discord", "60 MB → under 20 MB"], ["chat", "Send to #clips", "your channel, one click"], ["phone", "Make a vertical short", "9:16 for phones"], ["picture", "Make a GIF", "loops anywhere"], ["file", "Export", "any size, any place"]];
  rows.forEach(([g, l, sub], i) => {
    const y = 128 + i * 80;
    f.add(f.rect(76, y, 428, 68, 12, i ? t.s2 : t.wash, i ? "" : `stroke="${t.acc}"`));
    f.add(f.glyph(g, 96, y + 22, 22, i ? t.ink3 : t.accFg), f.text(134, y + 30, l, { size: 18, weight: 600, fill: i ? t.ink2 : t.ink, max: 350 }), f.text(134, y + 54, sub, { size: 15, fill: t.ink4, max: 350 }));
  });
  f.add(`<path d="M528 300h28M548 292l10 8-10 8" fill="none" stroke="${t.ink5}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>`);
  // A chat.
  f.add(f.panel(570, 60, 460, 480));
  f.add(f.text(594, 104, "# clips", { size: 20, weight: 600 }), f.rect(571, 124, 458, 1, 0, t.line));
  f.add(`<circle cx="612" cy="166" r="18" fill="${t.s4}"/>`, f.skel(642, 152, 90, 12, t.line3), f.skel(642, 174, 220, 10));
  const av = f.lin(MODS.lastshot.from, MODS.studio.from);
  f.add(`<circle cx="612" cy="226" r="18" fill="url(#${av})"/>`, f.text(642, 222, "you", { size: 17, weight: 600 }), f.text(682, 222, "Today at 21:05", { size: 13, fill: t.ink5 }));
  f.add(f.scene("arena", 642, 236, 352, 198, 10), `<circle cx="818" cy="335" r="26" fill="#000" opacity=".5"/>`, f.glyph("play", 805, 322, 26, "#fff", { fill: "#fff", sw: 1 }));
  f.add(f.text(642, 458, "Arena 21-04-17.mp4 · 9.6 MB", { size: 14, fill: t.ink4 }));
  f.add(f.rect(594, 480, 412, 44, 10, t.s2), f.text(612, 508, "Message #clips", { size: 15, fill: t.ink5 }));
  const [ck] = f.keys(886, 488, ["Ctrl", "V"], 15);
  f.add(ck);
  // The status card.
  f.add(f.panel(1080, 60, 460, 480));
  const ban = f.lin(MODS.lastshot.from, MODS.studio.to, { x2: 1, y2: 0 });
  const cp = f.id("c");
  f.defs.push(`<clipPath id="${cp}"><rect x="1080" y="60" width="460" height="480" rx="18"/></clipPath>`);
  f.add(`<g clip-path="url(#${cp})">${f.rect(1080, 60, 460, 104, 0, `url(#${ban})`)}</g>`);
  f.add(`<circle cx="1146" cy="168" r="48" fill="${t.s1}"/><circle cx="1146" cy="168" r="40" fill="url(#${av})"/><circle cx="1178" cy="198" r="11" fill="${t.ok}" stroke="${t.s1}" stroke-width="5"/>`);
  f.add(f.text(1106, 252, "player", { size: 24, weight: 700 }), f.rect(1106, 272, 410, 1, 0, t.line));
  f.add(f.text(1106, 306, "PLAYING A GAME", { size: 13, weight: 600, fill: t.ink5, ls: 1.2 }));
  f.add(f.scene("arena", 1106, 322, 88, 88, 16), f.icon("lastshot", 1166, 382, 40));
  f.add(f.text(1218, 346, "Arena", { size: 20, weight: 600 }), f.text(1218, 374, "Clipping with Lastshot", { size: 17, fill: t.ink3, max: 300 }), f.text(1218, 400, "12:04 elapsed", { size: 15, fill: t.ink5 }));
  f.add(f.rect(1106, 450, 410, 42, 10, t.s2, `stroke="${t.line}"`), f.text(1311, 477, "Get Lastshot", { size: 16, weight: 600, fill: t.ink2, anchor: "middle" }));
  return f;
};

FIGS.why = (theme) => {
  const f = new Fig("why", theme, 1600, 344, { title: "Under 10 MB, no account, local only, game-safe, GPU encoding, open source.", glowAt: [0.5, 0.5] });
  const t = f.t;
  const items = [["box", "Under 10 MB", "One portable exe, or a small installer"], ["noperson", "No account", "Nothing to sign up for"], ["nocloud", "Local only", "No uploads, no telemetry, no ads"], ["gamepad", "Game-safe", "Never takes the focus from a game"], ["chip", "GPU encoding", "NVENC, AMF and Quick Sync"], ["code", "Open source", "MIT licence, built in the open"]];
  items.forEach(([g, title, sub], i) => {
    const x = 40 + (i % 3) * 512, y = 40 + Math.floor(i / 3) * 140, w = 496;
    f.add(f.rect(x, y, w, 124, 18, t.s1, `stroke="${t.line}"`), f.rect(x + 24, y + 28, 68, 68, 18, t.wash), f.glyph(g, x + 41, y + 45, 34, t.accFg, { sw: 1.4 }));
    f.add(f.text(x + 116, y + 58, title, { size: 25, weight: 600, max: 360 }), f.text(x + 116, y + 92, sub, { size: 18, fill: t.ink3, max: 360 }));
  });
  return f;
};

// ---------------------------------------------------------------- write
mkdirSync(OUT, { recursive: true });
let total = 0;
const report = [];
for (const [name, make] of Object.entries(FIGS)) {
  for (const theme of ["dark", "light"]) {
    const f = make(theme);
    const s = f.toString();
    writeFileSync(join(OUT, `${name}-${theme}.svg`), s);
    total += s.length;
    report.push(`${name}-${theme}.svg ${(s.length / 1024).toFixed(1)} KB${f.warns.length ? "  CHECK: " + f.warns.join("; ") : ""}`);
  }
}
for (const m of ["replay", "record", "snip", "hub", "viewer", "files", "editor", "audio", "notes", "share", "studio", "lastshot"]) {
  const f = new Fig("icon", "dark", 64, 64, { title: m });
  f.defs = [];
  f.cache = new Map();
  f.body = [f.icon(m, 0, 0, 64)];
  const s = f.toString().replace(/<style>.*?<\/style>/, "");
  writeFileSync(join(OUT, `icon-${m}.svg`), s);
  total += s.length;
}
console.log(report.join("\n"));
console.log(`total ${(total / 1024).toFixed(1)} KB`);
