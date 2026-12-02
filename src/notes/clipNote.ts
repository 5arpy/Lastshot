import { cardRaw, fileSafe } from "./md";
import { notesApi, noteAddress } from "./api";

const stamp = (s: number) => {
  const t = Math.max(0, Math.floor(s));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const ss = String(t % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
};

/** Adds "- [m:ss] " to the note of this clip (made on first use, with the clip as a card). Returns the note's tab address. */
export async function noteAt(path: string, title: string, seconds: number | null, len?: number): Promise<string> {
  const base = fileSafe((title || path.split(/[\\/]/).pop() || "Clip").replace(/\.[a-z0-9]+$/i, "")) || "Clip";
  const id = `Clips/${base}`;
  const fresh = `# ${base}\n\n${cardRaw("clip", { path, title: base, len: len ? len.toFixed(1) : undefined })}\n\n`;
  const line = seconds === null ? "" : `- [${stamp(seconds)}] `;
  const at = await notesApi.append(id, fresh, line);
  return noteAddress(at);
}

/** "Note on this clip": the clip's note (made on first use) opens in a tab. */
export async function noteOnClip(path: string, title?: string): Promise<void> {
  const addr = await noteAt(path, title ?? "", null);
  const { openPage } = await import("../lib/shell");
  await openPage(addr, "tab");
}

/** A snip goes into a note's pictures and onto its end; no `target`: today's page. Returns the note's name. */
export async function pictureToNote(pngDataUrl: string, target?: string): Promise<string> {
  const { TEMPLATES, dayName } = await import("./templates");
  const d = new Date();
  const daily = TEMPLATES.find((t) => t.id === "daily")!;
  const id = target ?? (await notesApi.today(daily.body(dayName(d), d)));
  const b64 = pngDataUrl.slice(pngDataUrl.indexOf(",") + 1);
  const stamp = `${String(d.getHours()).padStart(2, "0")}-${String(d.getMinutes()).padStart(2, "0")}-${String(d.getSeconds()).padStart(2, "0")}`;
  const rel = await notesApi.asset(id, `Screenshot ${stamp}.png`, b64);
  await notesApi.append(id, "", `![](${rel})`);
  return id.split("/").pop() ?? id;
}
