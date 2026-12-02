/**
 * What Lastshot can show, by file name (pure: no app, no shell). The ONE
 * table behind every "open this file" in the app (openRouter.ts) and behind
 * which page an address is (pages.ts), so a file never opens in one place
 * and fails in another.
 */
import { VIEWABLE } from "../viewer/viewable";

export type Route = "viewer" | "editor" | "notes" | "text" | "pdf" | "windows";

/** Markdown: the Notes editor edits THAT file in place. */
export const MARKDOWN = /\.(md|markdown)$/i;
export const PDF = /\.pdf$/i;
export const PROJECT = /\.lsproj$/i;

const TEXT_EXTENSIONS = [
  "txt", "text", "log", "json", "jsonc", "jsonl", "csv", "tsv", "ini", "cfg", "conf", "config", "xml", "yaml", "yml", "toml", "env", "properties",
  "srt", "ass", "ssa", "vtt", "lrc", "nfo", "diff", "patch", "rst", "tex", "gitignore", "editorconfig",
  "js", "jsx", "mjs", "cjs", "tsx", "py", "rs", "go", "c", "h", "cpp", "hpp", "cc", "cs", "java", "kt", "lua", "rb", "php", "swift", "dart", "r",
  "sh", "bat", "cmd", "ps1", "html", "htm", "css", "scss", "sass", "less", "svg", "sql", "vue", "svelte", "gradle", "cmake", "mk",
];
/**
 * Plain text and code, viewed and edited in the text tab. Never run: a script
 * (.bat, .ps1, .js) is shown as text. `.ts` is left out on purpose: it is also
 * the MPEG transport-stream video, which the viewer lists.
 */
export const TEXTLIKE = new RegExp(`\\.(${TEXT_EXTENSIONS.join("|")})$`, "i");

/** Where a file of this name opens. Folders are the caller's business (they open in Files). */
export function fileRoute(path: string): Route {
  if (PROJECT.test(path)) return "editor";
  if (MARKDOWN.test(path)) return "notes";
  if (PDF.test(path)) return "pdf";
  if (VIEWABLE.test(path)) return "viewer";
  if (TEXTLIKE.test(path)) return "text";
  return "windows";
}

/** Lastshot shows it itself (not Windows' default app). */
export const inLastshot = (path: string): boolean => fileRoute(path) !== "windows";
/** A document Lastshot shows with its own pages (not media): Markdown, text, PDF. */
export const isDocRoute = (path: string): boolean => {
  const r = fileRoute(path);
  return r === "notes" || r === "text" || r === "pdf";
};

/**
 * A Markdown file outside the notes folder is a note with an absolute id:
 * `C:/Docs/readme.md` (forward slashes; the Rust side opens it in place).
 */
export const externalNoteId = (path: string): string => path.replace(/\\/g, "/");
/** True for a note id that names a file by its full path (not a note inside the notes folder). */
export const isExternalNoteId = (id: string): boolean => /^[a-z]:\//i.test(id) || id.startsWith("//");
/** The file a note id names, when it is one outside the notes folder. */
export const externalNotePath = (id: string): string | null => (isExternalNoteId(id) ? id.replace(/\//g, "\\") : null);
/** The part of `lastshot://notes/<sub>` that names this file. */
export const notesSubOf = (path: string): string => externalNoteId(path).split("/").map(encodeURIComponent).join("/");
