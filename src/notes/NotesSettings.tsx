import { useEffect, useState } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { isTauri } from "../lib/bridge";
import { Row, Toggle } from "../components/ui";
import { notesApi, type NotePrefs } from "./api";

/** Where notes live and whether a play session gets its own page. */
export default function NotesSettings() {
  const [p, setP] = useState<NotePrefs | null>(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    void notesApi.prefs().then(setP, () => {});
  }, []);
  if (!p) return null;
  const save = async (next: { dir?: string; session?: boolean }) => {
    setErr("");
    try {
      await notesApi.setPrefs(next);
      setP(await notesApi.prefs());
    } catch (e) {
      setErr(String(e));
    }
  };
  const pick = async () => {
    if (!isTauri()) return;
    const d = await openDialog({ directory: true, multiple: false, title: "Folder for your notes" });
    if (typeof d === "string" && d) void save({ dir: d });
  };
  return (
    <>
      <Row label="Notes folder" hint={`Plain .md files you can open in any editor. Moving it does not move old notes; copy them over if you want them there. Default: ${p.defaultDir}`}>
        <div className="flex max-w-[360px] flex-col items-end gap-1.5">
          <div className="truncate text-[12px] text-ink-2" title={p.dir}>{p.dir}</div>
          <div className="flex gap-2">
            <button type="button" className="rounded-md border border-line px-2.5 py-1 text-[12px] text-ink-2 hover:text-ink" onClick={pick}>Change…</button>
            {p.dir !== p.defaultDir && (
              <button type="button" className="rounded-md border border-line px-2.5 py-1 text-[12px] text-ink-2 hover:text-ink" onClick={() => void save({ dir: "" })}>Use default</button>
            )}
          </div>
          {err && <div className="text-[12px] text-red-400">{err}</div>}
        </div>
      </Row>
      <Row label="Session pages" hint="When you play, a note for that game and day collects your saved clips and marked moments, and carries over the tasks you left unchecked last time.">
        <Toggle on={p.session} onClick={() => void save({ session: !p.session })} label="Session pages" />
      </Row>
    </>
  );
}
