/**
 * The shared doing of the clip actions (see `clipActions.ts`): what each verb
 * does when it needs nothing from the window it was clicked in. Files, Home,
 * the capture hub, the editor's media bin and the viewer all start from these
 * and add only the verbs that mean something in their own window (Open, Open
 * in editor, the playlist's, a delete that moves on to the next clip).
 *
 * One behaviour per verb: Copy puts the file on the clipboard (a picture as a
 * picture), Delete goes to the Recycle Bin with a way back and asks for the
 * permanent one, Rename and Tag ask in the same small dialog.
 */
import { type BinData, type RenameData, type StarData, type TagData, hasTagNow, recordFiles, recordIrreversible, starsNow } from "./history/ops";
import { lastshot } from "./bridge";
import { errSentence } from "./errors";
import { fs } from "./files";
import { confirmAsk } from "./confirm";
import { describeDelete } from "./permDelete";
import { describeRecycle, recycleSafely } from "./safeDelete";
import { askText } from "./textAsk";
import type { ClipHandlers, Subject } from "./clipActions";
import { popOutClip, popOutPicturePath } from "../popout/frames";

export interface OpsCtx {
  /** Says what happened (a toast, or the hub's one-line note). */
  say: (tone: "ok" | "warn" | "err" | "info", title: string, body?: string) => void;
  /** Something on disk or in the library changed: refresh the list. */
  changed?: () => void;
}

const base = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? p;
const dirOf = (p: string) => p.replace(/[\\/][^\\/]*$/, "");

/** Copy: one picture goes on the clipboard as a picture, anything else as the file(s), ready to paste. */
export async function copyFiles(s: Subject, ctx: OpsCtx): Promise<void> {
  try {
    if (s.paths.length === 1 && s.kinds[0] === "picture") await lastshot.copyPictureFile(s.paths[0]);
    else if (s.paths.length === 1) await lastshot.copyClip(s.paths[0]);
    else await lastshot.copyClips(s.paths);
    ctx.say("ok", s.paths.length === 1 ? `Copied “${base(s.paths[0])}”` : `Copied ${s.paths.length} items`, "Paste it with Ctrl+V");
  } catch (e) {
    ctx.say("err", "Could not copy", errSentence(e));
  }
}

export function copyPathText(paths: string[], ctx: OpsCtx): void {
  const text = paths.map((p) => (/\s/.test(p) ? `"${p}"` : p)).join("\r\n");
  void navigator.clipboard
    ?.writeText(text)
    .then(() => ctx.say("ok", paths.length === 1 ? "Path copied" : `${paths.length} paths copied`, paths.length === 1 ? paths[0] : undefined))
    .catch((e) => ctx.say("err", "Could not copy the path", errSentence(e)));
}

/** Rename: asks for the new name (the part before the extension is selected), renames, refreshes. Returns the new path, or null. */
export async function renameWithAsk(path: string, ctx: OpsCtx): Promise<string | null> {
  const name = await askText({ title: "Rename", ok: "Rename", value: base(path), stem: true, rules: {} });
  if (!name || name === base(path)) return null;
  try {
    const np = await lastshot.renameLibraryItem(path, name);
    recordFiles(`Rename “${base(path)}” to “${base(np)}”`, { kind: "fs.rename", data: { from: path, to: np } satisfies RenameData });
    ctx.changed?.();
    return np;
  } catch (e) {
    ctx.say("err", "Could not rename", errSentence(e));
    return null;
  }
}

/** Delete: the Recycle Bin (or "delete for good?" on a drive without one); Shift asks first, then deletes permanently. */
export async function deleteWithAsk(paths: string[], permanent: boolean, ctx: OpsCtx): Promise<boolean> {
  try {
    if (permanent) {
      const n = paths.length;
      const yes = await confirmAsk({ title: n === 1 ? `Delete “${base(paths[0])}” permanently?` : `Delete ${n} items permanently?`, body: "It skips the Recycle Bin. This can't be undone.", confirmLabel: "Delete permanently", danger: true });
      if (!yes) return false;
      const report = await lastshot.deleteItemsPermanently(paths);
      const d = describeDelete(n, report);
      if (n - report.failed.length > 0) recordIrreversible(`Deleted ${n - report.failed.length} ${n - report.failed.length === 1 ? "item" : "items"} for good`, "they skipped the Recycle Bin");
      ctx.say(d.tone === "ok" ? "warn" : d.tone, d.title, d.body);
      ctx.changed?.();
      return report.failed.length === 0;
    }
    const r = await recycleSafely(paths);
    if (r.recycled.length) recordFiles(`Delete ${r.recycled.length} ${r.recycled.length === 1 ? "item" : "items"}`, { kind: "fs.bin", data: { paths: r.recycled, deleted: true } satisfies BinData });
    if (r.deleted.length) recordIrreversible(`Deleted ${r.deleted.length} ${r.deleted.length === 1 ? "item" : "items"} for good`, "their drive has no Recycle Bin");
    const d = describeRecycle(r);
    ctx.say(d.tone, d.title, d.body);
    ctx.changed?.();
    return r.recycled.length + r.deleted.length > 0;
  } catch (e) {
    ctx.say("err", "Could not delete", errSentence(e));
    return false;
  }
}

/** Save as: a Windows save dialog; the file is copied there (the original stays). */
export async function saveCopyAs(path: string, ctx: OpsCtx): Promise<void> {
  try {
    const { save } = await import("@tauri-apps/plugin-dialog");
    const ext = /\.([a-z0-9]+)$/i.exec(path)?.[1];
    const dest = await save({ title: "Save as", defaultPath: base(path), filters: ext ? [{ name: ext.toUpperCase(), extensions: [ext] }] : undefined });
    if (!dest) return;
    const dir = dirOf(dest);
    const pairs = await fs.transfer([path], dir, "copy");
    const made = pairs[0]?.[1];
    // The dialog's name wins over the copy's own.
    const want = base(dest);
    const final = made && base(made) !== want ? await lastshot.renameLibraryItem(made, want) : made;
    if (final) recordFiles(`Save a copy “${base(final)}”`, { kind: "fs.bin", data: { paths: [final], deleted: false } satisfies BinData });
    ctx.say("ok", "Saved a copy", final ?? dest);
    ctx.changed?.();
  } catch (e) {
    ctx.say("err", "Could not save a copy", errSentence(e));
  }
}

/** The verbs that need nothing from the window they were clicked in. A surface spreads these and adds its own. */
export function sharedHandlers(ctx: OpsCtx): ClipHandlers {
  return {
    copy: (s) => void copyFiles(s, ctx),
    "copy-path": (s) => copyPathText(s.paths, ctx),
    "show-folder": (s) => void lastshot.revealClip(s.paths[0]).catch((e) => ctx.say("err", "Could not show the file in its folder", errSentence(e))),
    note: (s) => void import("../notes/clipNote").then((m) => m.noteOnClip(s.paths[0])).catch((e) => ctx.say("err", "Could not open the note", errSentence(e))),
    "open-default": (s) => void lastshot.openClip(s.paths[0]).catch((e) => ctx.say("err", "Could not open it", errSentence(e))),
    "open-with": (s) => void fs.openWith(s.paths[0]).catch((e) => ctx.say("err", "Could not open “Open with”", errSentence(e))),
    pin: (s) => void (s.kinds[0] === "picture" ? popOutPicturePath(s.paths[0]) : popOutClip({ path: s.paths[0], title: base(s.paths[0]) })).catch((e) => ctx.say("err", "Could not pin it", errSentence(e))),
    star: (s) => {
      const was = starsNow(s.paths);
      return void lastshot
        .setClipsFavorite(s.paths, !s.starred)
        .then(() => {
          recordFiles(s.starred ? "Remove from Starred" : "Add to Starred", { kind: "clip.star", data: { paths: s.paths, was, now: !s.starred } satisfies StarData });
          ctx.say("ok", s.starred ? "Removed from Starred" : "Added to Starred");
          ctx.changed?.();
        })
        .catch((e) => ctx.say("err", "Could not star the clip", errSentence(e)));
    },
    tag: (s) =>
      void askText({ title: "Add a tag", ok: "Add tag", placeholder: "for example: ace", rules: { free: true, max: 24 } }).then((t) => {
        const tag = t?.trim().replace(/^#/, "").slice(0, 24);
        if (!tag) return;
        const had = hasTagNow(s.paths, tag);
        return lastshot
          .addClipsTag(s.paths, tag)
          .then((n) => {
            recordFiles(`Tag #${tag}`, { kind: "clip.tag", data: { paths: s.paths, tag, add: true, had } satisfies TagData });
            ctx.say("ok", `Tagged ${n} ${n === 1 ? "clip" : "clips"} #${tag}`);
            ctx.changed?.();
          })
          .catch((e) => ctx.say("err", "Could not update tags", errSentence(e)));
      }),
    untag: (s) =>
      void askText({ title: "Remove a tag", ok: "Remove tag", placeholder: "the tag to take off", rules: { free: true, max: 24 } }).then((t) => {
        const tag = t?.trim().replace(/^#/, "");
        if (!tag) return;
        const had = hasTagNow(s.paths, tag);
        return lastshot
          .removeClipsTag(s.paths, tag)
          .then((n) => {
            recordFiles(`Untag #${tag}`, { kind: "clip.tag", data: { paths: s.paths, tag, add: false, had } satisfies TagData });
            ctx.say("ok", `Removed #${tag} from ${n} ${n === 1 ? "clip" : "clips"}`);
            ctx.changed?.();
          })
          .catch((e) => ctx.say("err", "Could not update tags", errSentence(e)));
      }),
    rename: (s) => void renameWithAsk(s.paths[0], ctx),
    delete: (s, ev) => void deleteWithAsk(s.paths, !!ev?.shiftKey || s.shift, ctx),
    "save-as": (s) => void saveCopyAs(s.paths[0], ctx),
  };
}
