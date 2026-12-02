/**
 * Updates, the pure part: GitHub's release list → versions, tracks and
 * notes; what to tell this user; what "What's new" lists between two
 * versions. No I/O here (the store in updateStore.ts does that), so every
 * rule is a unit test.
 *
 * Release notes format (docs/RELEASING.md): an optional "# title", one
 * short paragraph (the summary), then "## Important fixes", "## New",
 * "## Fixed", "## Changed", "## Known limits" with "- **Title.** text"
 * bullets. "(since 2.0.0-beta.1)" at the end of an important fix says
 * from which version the problem exists. Anything else is shown as plain
 * lines, never as raw markdown.
 */
import { isNewerVersion } from "./bridge";

export type Track = "stable" | "beta";
export type GroupKind = "important" | "new" | "fixed" | "changed" | "known" | "other";

export interface NoteItem {
  /** The bold lead ("Settings opens again."), may be empty. */
  title: string;
  text: string;
  /** The first version with the problem (important fixes). */
  since?: string;
}
export interface NoteGroup {
  kind: GroupKind;
  heading: string;
  items: NoteItem[];
}
export interface Notes {
  summary: string;
  groups: NoteGroup[];
  /** False: the body did not follow the format (shown as plain lines). */
  structured: boolean;
}
export interface Asset {
  name: string;
  url: string;
  size: number;
  /** Lowercase hex, from GitHub's digest. */
  sha256?: string;
}
export interface Release {
  version: string;
  tag: string;
  track: Track;
  /** ISO date it was published. */
  date: string;
  url: string;
  notes: Notes;
  portable?: Asset;
  installer?: Asset;
  sums?: Asset;
}

// ------------------------------------------------------------- versions

/** "v2.0.0-beta.3+abc" or "2.0.0-beta.3 · build abc" → "2.0.0-beta.3". */
export const cleanVersion = (v: string): string => v.trim().replace(/^v/i, "").split(/[+\s]/)[0];

/** A real version tag ("v2.0.0", "2.0.0-beta.3"), not a word. */
export const isVersion = (v: string): boolean => /^\d+(\.\d+){0,3}(-[0-9A-Za-z.-]+)?$/.test(cleanVersion(v));

export const isBetaVersion = (v: string): boolean => cleanVersion(v).includes("-");

/** -1, 0 or 1 in semver order. */
export function compareVersions(a: string, b: string): number {
  if (isNewerVersion(a, b)) return 1;
  if (isNewerVersion(b, a)) return -1;
  return 0;
}

/** "2.0.0-beta.3" → "2.0 beta 3", "2.0.0" → "2.0", "1.9.1" → "1.9.1", "2.0.0-rc.1" → "2.0 RC 1". */
export function versionLabel(v: string): string {
  const s = cleanVersion(v);
  const dash = s.indexOf("-");
  const core = (dash < 0 ? s : s.slice(0, dash)).split(".");
  while (core.length > 2 && core[core.length - 1] === "0") core.pop();
  if (core.length === 1) core.push("0");
  const pre = dash < 0 ? "" : s.slice(dash + 1);
  if (!pre) return core.join(".");
  const words = pre
    .split(".")
    .map((p) => (/^rc$/i.test(p) ? "RC" : /^\d+$/.test(p) ? p : p.toLowerCase()))
    .join(" ");
  return `${core.join(".")} ${words}`;
}

export const trackOf = (v: string, prerelease?: boolean): Track => (prerelease || isBetaVersion(v) ? "beta" : "stable");
export const trackName = (t: Track): string => (t === "beta" ? "Beta" : "Stable");

// ---------------------------------------------------------------- notes

const strip = (s: string): string =>
  s
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ")
    .trim();

function headingKind(h: string): GroupKind | "skip" {
  const w = h.trim().toLowerCase().split(/\s+/)[0] ?? "";
  if (w.startsWith("important") || w === "security") return "important";
  if (w === "new" || w === "added") return "new";
  if (w === "fixed" || w === "fixes") return "fixed";
  if (w === "changed" || w === "improved" || w === "changes") return "changed";
  if (w === "known") return "known";
  if (w === "download" || w === "downloads" || w === "install" || w === "assets" || w === "checksums") return "skip";
  return "other";
}

function toItem(raw: string): NoteItem {
  let s = raw.trim();
  let since: string | undefined;
  const m = s.match(/\(since\s+v?([0-9][\w.-]*)\)\s*\.?\s*$/i);
  if (m) {
    since = cleanVersion(m[1]);
    s = s.slice(0, m.index).trim();
  }
  const lead = s.match(/^\*\*([^*]+)\*\*\s*(.*)$/s);
  if (lead) return { title: strip(lead[1]), text: strip(lead[2]), since };
  return { title: "", text: strip(s), since };
}

/** Release notes → summary and groups (the format above; anything else as plain lines). */
/**
 * Download and install boilerplate outside the sections (old releases put it
 * at the top): not what changed, so What's new leaves it out.
 */
const BOILERPLATE = /^(\*\*)?(download|install)\b|windows protected your pc|run anyway|^see \[?changelog/i;

export function parseNotes(body: string | null | undefined): Notes {
  const lines = (body ?? "").replace(/\r/g, "").split("\n");
  const groups: NoteGroup[] = [];
  let summary = "";
  let cur: NoteGroup | null = null;
  let skip = false;
  let item: string | null = null;
  let para: string[] = [];
  let structured = false;
  const loose: NoteItem[] = [];
  const flushItem = () => {
    if (item === null) return;
    const raw = item;
    const it = toItem(item);
    item = null;
    if (!it.text && !it.title) return;
    if (skip || (!cur && BOILERPLATE.test(strip(raw)))) return;
    if (/^important[:.]?$/i.test(it.title) || /^important:/i.test(it.text)) {
      const fixed = { ...it, title: it.title.replace(/^important[:.]?\s*/i, ""), text: it.text.replace(/^important:\s*/i, "") };
      const g = groups.find((x) => x.kind === "important") ?? (groups.push({ kind: "important", heading: "Important fixes", items: [] }), groups[groups.length - 1]);
      g.items.push(fixed);
      return;
    }
    if (cur) cur.items.push(it);
    else loose.push(it);
  };
  const flushPara = () => {
    if (!para.length) return;
    const text = para.join(" ");
    para = [];
    if (!cur && BOILERPLATE.test(strip(text))) return;
    if (!cur && !summary && !groups.length) summary = strip(text);
    else if (!skip) {
      const it = toItem(text);
      if (cur) cur.items.push(it);
      else loose.push(it);
    }
  };
  for (const line of lines) {
    const h = line.match(/^\s{0,3}(#{1,4})\s+(.*)$/);
    if (h) {
      flushItem();
      flushPara();
      if (h[1].length === 1) continue; // the title
      const kind = headingKind(h[2]);
      skip = kind === "skip";
      if (kind === "skip") {
        cur = null;
        continue;
      }
      if (kind !== "other") structured = true;
      cur = groups.find((g) => g.kind === kind && kind !== "other") ?? null;
      if (!cur) {
        cur = { kind, heading: kind === "other" ? strip(h[2]) : HEADINGS[kind], items: [] };
        groups.push(cur);
      }
      continue;
    }
    const b = line.match(/^\s*[-*+]\s+(.*)$/) ?? line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (b) {
      flushPara();
      flushItem();
      item = b[1];
      continue;
    }
    if (!line.trim()) {
      flushItem();
      flushPara();
      continue;
    }
    if (item !== null) item += ` ${line.trim()}`;
    else para.push(line.trim());
  }
  flushItem();
  flushPara();
  if (loose.length) groups.unshift({ kind: "other", heading: "Notes", items: loose });
  const order: GroupKind[] = ["important", "new", "fixed", "changed", "other", "known"];
  const out = groups.filter((g) => g.items.length > 0).sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
  return { summary, groups: out, structured };
}

export const HEADINGS: Record<GroupKind, string> = {
  important: "Important fixes",
  new: "New",
  fixed: "Fixed",
  changed: "Changed",
  known: "Known limits",
  other: "Notes",
};

// -------------------------------------------------------------- releases

interface GhAsset {
  name?: string;
  browser_download_url?: string;
  size?: number;
  digest?: string | null;
}
interface GhRelease {
  tag_name?: string;
  draft?: boolean;
  prerelease?: boolean;
  published_at?: string | null;
  created_at?: string;
  html_url?: string;
  body?: string | null;
  assets?: GhAsset[];
}

const hex = (d?: string | null): string | undefined => {
  const h = (d ?? "").replace(/^sha256:/i, "").toLowerCase();
  return /^[0-9a-f]{64}$/.test(h) ? h : undefined;
};

function asset(a: GhAsset): Asset | undefined {
  if (!a.name || !a.browser_download_url) return undefined;
  return { name: a.name, url: a.browser_download_url, size: a.size ?? 0, sha256: hex(a.digest) };
}

/** GitHub's list → releases, newest version first (drafts and non-version tags left out). */
export function parseReleases(json: unknown): Release[] {
  if (!Array.isArray(json)) return [];
  const out: Release[] = [];
  for (const r of json as GhRelease[]) {
    if (!r || r.draft || !r.tag_name || !isVersion(r.tag_name)) continue;
    const version = cleanVersion(r.tag_name);
    const assets = (r.assets ?? []).map(asset).filter((a): a is Asset => !!a);
    out.push({
      version,
      tag: r.tag_name,
      track: trackOf(version, r.prerelease),
      date: r.published_at ?? r.created_at ?? "",
      url: r.html_url ?? `https://github.com/5arpy/Lastshot/releases/tag/${r.tag_name}`,
      notes: parseNotes(r.body),
      portable: assets.find((a) => a.name.toLowerCase() === "lastshot_windows_x64.exe"),
      installer: assets.find((a) => /_x64-setup\.exe$/i.test(a.name)),
      sums: assets.find((a) => /^sha256sums(\.txt)?$/i.test(a.name)),
    });
  }
  return out.sort((a, b) => compareVersions(b.version, a.version));
}

// --------------------------------------------------------- what to tell

/** The betas setting: "auto" follows what you run. */
export type BetaPref = "auto" | "stable" | "beta";
export const followsBetas = (pref: BetaPref | undefined, current: string): boolean => (pref === "beta" ? true : pref === "stable" ? false : isBetaVersion(current));

export const newestOf = (rs: Release[], track: Track): Release | undefined => rs.find((r) => r.track === track);

/** What the notice tells: the newest newer version of a followed track, and the other track's when it is newer too. */
export function whatToTell(rs: Release[], current: string, betas: boolean, skipped: string[] = []): { primary: Release | null; alsoOut: Release | null } {
  const newer = rs.filter((r) => compareVersions(r.version, current) > 0 && !skipped.includes(r.version));
  const stable = newer.find((r) => r.track === "stable") ?? null;
  const beta = betas ? (newer.find((r) => r.track === "beta") ?? null) : null;
  if (!stable && !beta) return { primary: null, alsoOut: null };
  if (stable && beta) return compareVersions(beta.version, stable.version) > 0 ? { primary: beta, alsoOut: stable } : { primary: stable, alsoOut: null };
  return { primary: stable ?? beta, alsoOut: null };
}

export type Relation = "newer" | "older" | "same";
export const relationOf = (target: string, current: string): Relation => {
  const c = compareVersions(target, current);
  return c > 0 ? "newer" : c < 0 ? "older" : "same";
};

export interface Range {
  target: Release;
  relation: Relation;
  /** Shown, newest first. */
  shown: Release[];
  /** Betas between, folded under a stable target. */
  folded: Release[];
  /** Going back: the versions you'd leave (folded). */
  leaving: Release[];
  /** Important fixes that apply to the version you run. */
  recommended: NoteItem[];
  /** The list may not reach back to your version (GitHub gave the newest 20). */
  truncated: boolean;
}

/** What "What's new" shows from `current` to `target`. */
export function rangeFor(rs: Release[], current: string, target: Release): Range {
  const relation = relationOf(target.version, current);
  const oldest = rs[rs.length - 1];
  const truncated = relation === "newer" && rs.length >= 20 && !!oldest && compareVersions(oldest.version, current) > 0;
  if (relation !== "newer") {
    const leaving = relation === "older" ? rs.filter((r) => compareVersions(r.version, target.version) > 0 && compareVersions(r.version, current) <= 0) : [];
    return { target, relation, shown: [target], folded: [], leaving, recommended: [], truncated: false };
  }
  const between = rs.filter((r) => compareVersions(r.version, current) > 0 && compareVersions(r.version, target.version) <= 0);
  const shown = target.track === "stable" ? between.filter((r) => r.track === "stable") : between;
  const folded = target.track === "stable" ? between.filter((r) => r.track === "beta") : [];
  const recommended: NoteItem[] = [];
  for (const r of between)
    for (const g of r.notes.groups)
      if (g.kind === "important")
        for (const it of g.items) if (!it.since || compareVersions(current, it.since) >= 0) recommended.push(it);
  return { target, relation, shown, folded, leaving: [], recommended, truncated };
}

/** "Stable · newer than your 2.0 beta 3". */
export function relationLine(target: Release, current: string): string {
  const rel = relationOf(target.version, current);
  const your = versionLabel(current);
  return `${trackName(target.track)} · ${rel === "same" ? `the version you have` : `${rel} than your ${your}`}`;
}

/** The asset this copy takes ("portable" or "installer"), if the release has it with a way to check it. */
export function assetFor(r: Release, kind: "portable" | "installer" | ""): Asset | undefined {
  const a = kind === "portable" ? r.portable : kind === "installer" ? r.installer : undefined;
  return a && (a.sha256 || r.sums) ? a : undefined;
}

/** "2 h ago", "3 days ago". */
export function ago(ms: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  const d = Math.round(s / 86400);
  return d === 1 ? "yesterday" : `${d} days ago`;
}

export const mb = (b: number): string => `${(b / 1048576).toFixed(1)} MB`;

/** "1 Dec 2026" from an ISO date. */
export function dateLabel(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}
