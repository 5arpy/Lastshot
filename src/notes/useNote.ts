/**
 * One open note: loading it, keeping every word safe, and one undo for all of
 * it.
 *
 * - Autosave about 0.7 s after the last key, on leaving the note, when the
 *   window is hidden and on Ctrl+S. A save is atomic in Rust; if it fails the
 *   text stays here, the status says why, and the next change tries again.
 * - A draft copy goes to local storage while there are unsaved words, so a
 *   crash in that moment still loses nothing: the next open offers it back.
 * - The file is checked every few seconds while the tab is on screen. A change
 *   from outside (a sync tool, another editor, a session page written while
 *   you play) is taken in: reloaded when you have no edits, merged when it only
 *   added text at the end, and shown as a choice when both changed.
 * - Undo and redo cover the whole note (typing, cards, ticks), one step per
 *   pause in typing.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { notesApi, type NoteFile } from "./api";
import type { Sel, Sidecar } from "./NoteEditor";

export type SaveState = "saved" | "saving" | "dirty" | "error";

interface Loaded {
  text: string;
  dir: string;
  readonly: boolean;
}

const DRAFT = (id: string) => `lastshot.notes.draft:${id}`;
const readDraft = (id: string): { text: string; base: number } | null => {
  try {
    const raw = localStorage.getItem(DRAFT(id));
    return raw ? (JSON.parse(raw) as { text: string; base: number }) : null;
  } catch {
    return null;
  }
};
const writeDraft = (id: string, v: { text: string; base: number } | null) => {
  try {
    if (v) localStorage.setItem(DRAFT(id), JSON.stringify(v));
    else localStorage.removeItem(DRAFT(id));
  } catch {
    /* no storage: the save is the only copy */
  }
};

const parseSidecar = (s: string): Sidecar => {
  try {
    const v = JSON.parse(s || "{}");
    return v && typeof v === "object" ? (v as Sidecar) : {};
  } catch {
    return {};
  }
};

export function useNote(id: string | null, active: boolean) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [status, setStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [loadError, setLoadError] = useState("");
  const [text, setTextState] = useState("");
  const [sidecar, setSidecarState] = useState<Sidecar>({});
  const [save, setSave] = useState<SaveState>("saved");
  const [saveError, setSaveError] = useState("");
  const [conflict, setConflict] = useState<NoteFile | null>(null);
  const [recovered, setRecovered] = useState<string | null>(null);
  const [gone, setGone] = useState(false);
  const [focusReq, setFocusReq] = useState<(Sel & { nonce: number }) | null>(null);
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);

  const idRef = useRef<string | null>(null);
  const textRef = useRef("");
  const sidecarRef = useRef<Sidecar>({});
  const baseRef = useRef(0);
  const savedText = useRef("");
  const savedSidecar = useRef("{}");
  const saving = useRef(false);
  const again = useRef(false);
  const timer = useRef<number | undefined>(undefined);
  const draftTimer = useRef<number | undefined>(undefined);
  const nonce = useRef(1);
  const hist = useRef<{ stack: { text: string; sel?: Sel }[]; i: number; key: string; at: number }>({ stack: [], i: 0, key: "", at: 0 });
  const goneRef = useRef(false);
  goneRef.current = gone;

  const syncUndoFlags = () => {
    setCanUndo(hist.current.i > 0);
    setCanRedo(hist.current.i < hist.current.stack.length - 1);
  };

  // ------------------------------------------------------------ saving
  const doSave = useCallback(async (force = false): Promise<void> => {
    const nid = idRef.current;
    if (!nid) return;
    if (saving.current) {
      again.current = true;
      return;
    }
    const t = textRef.current;
    const sc = JSON.stringify(sidecarRef.current);
    if (t === savedText.current && sc === savedSidecar.current && !force) {
      setSave("saved");
      return;
    }
    saving.current = true;
    setSave("saving");
    try {
      const ms = await notesApi.write(nid, t, sc === "{}" && savedSidecar.current === "{}" ? undefined : sc, baseRef.current || undefined, force);
      if (idRef.current !== nid) return;
      baseRef.current = ms;
      savedText.current = t;
      savedSidecar.current = sc;
      setSaveError("");
      setGone(false);
      if (textRef.current === t) {
        setSave("saved");
        writeDraft(nid, null);
      } else setSave("dirty");
    } catch (e) {
      const msg = String((e as { message?: string })?.message ?? e).replace(/^Error: /, "");
      if (msg === "CHANGED") {
        await syncFromDisk(true);
      } else {
        setSaveError(msg);
        setSave("error");
      }
    } finally {
      saving.current = false;
      if (again.current && idRef.current === nid) {
        again.current = false;
        schedule(300);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const schedule = useCallback(
    (ms = 700) => {
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => void doSave(), ms);
    },
    [doSave],
  );

  // ------------------------------------------------------------ the file changed outside
  const syncFromDisk = useCallback(
    async (afterFailedSave = false): Promise<void> => {
      const nid = idRef.current;
      if (!nid) return;
      let disk: NoteFile;
      try {
        disk = await notesApi.read(nid);
      } catch {
        if (idRef.current === nid) {
          setGone(true);
          if (afterFailedSave) setSave("error");
        }
        return;
      }
      if (idRef.current !== nid) return;
      setGone(false);
      if (disk.modifiedMs === baseRef.current && !afterFailedSave) return;
      const local = textRef.current;
      if (disk.text === savedText.current) {
        // Only the time changed (a sync tool touched it).
        baseRef.current = disk.modifiedMs;
        if (afterFailedSave) void doSave();
        return;
      }
      if (local === savedText.current) {
        // No edits here: take the new text.
        baseRef.current = disk.modifiedMs;
        savedText.current = disk.text;
        textRef.current = disk.text;
        setTextState(disk.text);
        hist.current = { stack: [{ text: disk.text }], i: 0, key: "", at: 0 };
        syncUndoFlags();
        setSave("saved");
        return;
      }
      if (disk.text.startsWith(savedText.current)) {
        // The outside change only added text at the end (a session page, a sync tool): both are kept.
        const tail = disk.text.slice(savedText.current.length);
        const merged = local + (local.endsWith("\n") || tail.startsWith("\n") ? "" : "\n") + tail;
        baseRef.current = disk.modifiedMs;
        savedText.current = disk.text;
        textRef.current = merged;
        setTextState(merged);
        pushHist(merged, undefined, "merge");
        setSave("dirty");
        schedule(200);
        return;
      }
      setConflict(disk);
      setSave("dirty");
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [doSave, schedule],
  );

  // ------------------------------------------------------------ history
  const pushHist = (next: string, sel?: Sel, key = "") => {
    const h = hist.current;
    const now = Date.now();
    if (key && h.key === key && now - h.at < 1000 && h.i === h.stack.length - 1 && h.stack.length > 1) {
      h.stack[h.i] = { text: next, sel };
    } else {
      h.stack.length = h.i + 1;
      h.stack.push({ text: next, sel });
      if (h.stack.length > 300) h.stack.shift();
      h.i = h.stack.length - 1;
    }
    h.key = key;
    h.at = now;
    syncUndoFlags();
  };

  const setText = useCallback(
    (next: string, o?: { sel?: Sel; coalesce?: string }) => {
      if (next === textRef.current) return;
      textRef.current = next;
      setTextState(next);
      pushHist(next, o?.sel, o?.coalesce ?? "");
      setSave("dirty");
      const nid = idRef.current;
      if (nid) {
        window.clearTimeout(draftTimer.current);
        draftTimer.current = window.setTimeout(() => writeDraft(nid, { text: textRef.current, base: baseRef.current }), 300);
      }
      schedule();
    },
    [schedule],
  );

  const step = (dir: -1 | 1) => {
    const h = hist.current;
    const to = h.i + dir;
    if (to < 0 || to >= h.stack.length) return;
    const from = h.stack[h.i];
    h.i = to;
    h.key = "";
    const e = h.stack[to];
    textRef.current = e.text;
    setTextState(e.text);
    const sel = (dir === -1 ? from.sel : e.sel) ?? undefined;
    if (sel) setFocusReq({ ...sel, nonce: nonce.current++ });
    syncUndoFlags();
    setSave("dirty");
    schedule();
  };

  const setSidecar = useCallback(
    (s: Sidecar) => {
      sidecarRef.current = s;
      setSidecarState(s);
      setSave("dirty");
      schedule(400);
    },
    [schedule],
  );

  // ------------------------------------------------------------ loading
  const flush = useCallback(async () => {
    window.clearTimeout(timer.current);
    if (idRef.current && !goneRef.current && (textRef.current !== savedText.current || JSON.stringify(sidecarRef.current) !== savedSidecar.current)) await doSave();
  }, [doSave]);

  useEffect(() => {
    let alive = true;
    const prev = idRef.current;
    if (prev && prev !== id) void flush();
    idRef.current = id;
    setConflict(null);
    setRecovered(null);
    setGone(false);
    setSaveError("");
    setFocusReq(null);
    window.clearTimeout(timer.current);
    if (!id) {
      setStatus("idle");
      setLoaded(null);
      return;
    }
    setStatus("loading");
    notesApi
      .read(id)
      .then((f) => {
        if (!alive) return;
        textRef.current = f.text;
        savedText.current = f.text;
        baseRef.current = f.modifiedMs;
        sidecarRef.current = parseSidecar(f.sidecar);
        savedSidecar.current = f.sidecar ? JSON.stringify(sidecarRef.current) : "{}";
        hist.current = { stack: [{ text: f.text }], i: 0, key: "", at: 0 };
        syncUndoFlags();
        setTextState(f.text);
        setSidecarState(sidecarRef.current);
        setLoaded({ text: f.text, dir: f.dir, readonly: f.readonly });
        setSave("saved");
        setStatus("ready");
        const d = readDraft(id);
        if (d && d.text !== f.text) setRecovered(d.text);
        else if (d) writeDraft(id, null);
      })
      .catch((e) => {
        if (!alive) return;
        setLoadError(String((e as { message?: string })?.message ?? e).replace(/^Error: /, ""));
        setStatus("error");
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  // Leaving, hiding the window, closing: nothing waits for the timer.
  useEffect(() => {
    const hide = () => document.visibilityState === "hidden" && void flush();
    const unload = () => void flush();
    document.addEventListener("visibilitychange", hide);
    window.addEventListener("pagehide", unload);
    window.addEventListener("beforeunload", unload);
    return () => {
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("pagehide", unload);
      window.removeEventListener("beforeunload", unload);
      void flush();
    };
  }, [flush]);

  // A change from outside, noticed while this tab is on screen.
  useEffect(() => {
    if (!active || !id || status !== "ready") return;
    const check = async () => {
      if (saving.current || document.visibilityState !== "visible") return;
      try {
        const ms = await notesApi.statTime(id);
        if (ms && ms !== baseRef.current && idRef.current === id) await syncFromDisk();
        else if (!ms && !goneRef.current) setGone(true);
      } catch {
        /* a share that does not answer: try again next time */
      }
    };
    const t = window.setInterval(() => void check(), 2500);
    const vis = () => document.visibilityState === "visible" && void check();
    document.addEventListener("visibilitychange", vis);
    window.addEventListener("focus", vis);
    void check();
    return () => {
      window.clearInterval(t);
      document.removeEventListener("visibilitychange", vis);
      window.removeEventListener("focus", vis);
    };
  }, [active, id, status, syncFromDisk]);

  // ------------------------------------------------------------ choices
  return {
    status,
    loadError,
    loaded,
    text,
    setText,
    sidecar,
    setSidecar,
    save,
    saveError,
    saveNow: () => flush().then(() => doSave(false)),
    retry: () => void doSave(),
    undo: () => step(-1),
    redo: () => step(1),
    canUndo,
    canRedo,
    focusReq,
    conflict,
    keepMine: () => {
      const c = conflict;
      setConflict(null);
      if (c) baseRef.current = c.modifiedMs;
      void doSave(true);
    },
    /** Takes the other text; what was typed here is handed to `keepCopy` first (it makes a note of it). */
    useTheirs: async (keepCopy: (mine: string) => Promise<void>) => {
      const c = conflict;
      if (!c) return;
      await keepCopy(textRef.current);
      baseRef.current = c.modifiedMs;
      savedText.current = c.text;
      textRef.current = c.text;
      setTextState(c.text);
      hist.current = { stack: [{ text: c.text }], i: 0, key: "", at: 0 };
      syncUndoFlags();
      setConflict(null);
      setSave("saved");
    },
    recovered,
    restoreDraft: () => {
      if (recovered !== null) setText(recovered);
      setRecovered(null);
    },
    discardDraft: () => {
      if (id) writeDraft(id, null);
      setRecovered(null);
    },
    gone,
    /** The file is gone: write the text again under the same name. */
    saveAgain: () => {
      baseRef.current = 0;
      setGone(false);
      void doSave(true);
    },
    /** Puts earlier text in as the next undo step (restoring a version). */
    restoreText: (t: string) => setText(t),
    reload: () => syncFromDisk(),
  };
}
