/**
 * The picture editor: marks up one picture with the shared markup engine
 * (useMarkup + AnnotationLayer + draw.ts) and crops, turns and mirrors it.
 *
 * - Opens over the viewer (a picture, or a video's frame). The picture's own
 *   file is never changed unless the user picks "Save over"; Save writes a copy
 *   next to it ("name (marked).png"), and the next Save updates that copy.
 * - Saved copies stay editable: the objects and the original pixels are kept in
 *   the app's data folder (never in or next to the file), so opening the copy
 *   again brings the arrows and blur boxes back as objects.
 * - Every change is one step in the app's undo history.
 */
import { controlKeepsKey, isTextField } from "../lib/keyFocus";
import { printPicture } from "../lib/printPicture";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import AnnotationLayer, { type LayerView } from "./AnnotationLayer";
import StyleControls, { TOOLS } from "./StyleControls";
import CropBox from "./CropBox";
import { ImageCache, drawShape } from "./draw";
import { type Shape, type Tool, IS_LINE, shapeId } from "./shapes";
import { type PictureOps, type Rect, NO_OPS, makeScene, outSize, parseScene } from "./scene";
import { basePicture, cropEdit, mirrorEdit, orient, turnEdit } from "./picture";
import { storedFor } from "./clipboard";
import { markupKey, markupKeymap, markupTip } from "./markupKeys";
import { type MarkupState, useMarkup } from "./useMarkup";
import { SNIP_TOOL_KEYS } from "../editor/keys";
import { useShortcuts } from "../lib/useShortcuts";
import { assetUrl, lastshot } from "../lib/bridge";
import { confirmAsk } from "../lib/confirm";
import { errText } from "../lib/errors";
import { saveCanvasAs } from "../lib/snipSave";
import { postToEditor } from "../editor/inbox";
import { openPage } from "../lib/shell";
import type { OcrResult } from "../lib/types";
import { cn } from "../utils/cn";
import { CloseX } from "../components/Popup";
import PopMenu, { type PopMenuItem } from "../components/PopMenu";

export interface PictureEditorProps {
  /** The picture: a file path, or a frame (a PNG data URL) with no file yet. */
  source: { path: string } | { png: string };
  /** The name new copies start from, without extension ("Clip 12-03 frame 0:14"). */
  name: string;
  /** Where a new copy goes (default: next to the file; for a frame, the clip's folder). */
  dir: string | null;
  /** Opens straight into the crop. */
  startCrop?: boolean;
  /** Closed: `saved` is the last file written (the viewer shows it), null when nothing was saved. */
  onClose: (saved: string | null) => void;
  onToast?: (tone: "ok" | "info" | "warn" | "err", title: string, body?: string, action?: undefined, more?: undefined, file?: string) => void;
}

interface Loaded {
  img: HTMLImageElement;
  initial: MarkupState;
  /** The picture being saved over by Save (our own marked copy), else null (Save writes a new copy). */
  own: string | null;
  scopeId: string;
}

const MAIN: Tool[] = ["select", "pen", "highlight", "arrow", "line", "rect", "ellipse", "text", "step", "blur", "pixelate", "spotlight"];
const MORE: Tool[] = ["diamond", "callout", "redact", "magnifier", "emoji", "eraser", "eyedropper"];
const STYLE_OPEN_KEY = "lastshot.markup.styleOpen";
const OVER_OK_KEY = "lastshot.markup.overOk";

const loadImage = (src: string) =>
  new Promise<HTMLImageElement>((ok, fail) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => ok(img);
    img.onerror = () => fail(new Error("The picture could not be read."));
    img.src = src;
  });

const stemOf = (p: string) => (p.split(/[\\/]/).pop() ?? p).replace(/\.[^.]+$/, "");
const dirOfPath = (p: string) => p.replace(/[\\/][^\\/]*$/, "");

/** Loads the picture (and its kept objects when it is one of our marked copies), then shows the editor. */
export default function PictureEditor(p: PictureEditorProps) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const key = "path" in p.source ? p.source.path : p.source.png;
  useEffect(() => {
    let alive = true;
    setLoaded(null);
    setFailed(null);
    void (async () => {
      try {
        const path = "path" in p.source ? p.source.path : null;
        const kept = path ? await lastshot.markupGet(path) : null;
        const scene = kept ? parseScene(kept.scene) : null;
        const img = await loadImage(kept && scene ? assetUrl(kept.base) : path ? assetUrl(path) : (p.source as { png: string }).png);
        if (!alive) return;
        const fits = scene && scene.w === img.naturalWidth && scene.h === img.naturalHeight;
        setLoaded({
          img,
          initial: fits ? { shapes: scene.shapes, ops: scene.ops } : { shapes: [], ops: NO_OPS },
          own: fits ? path : null,
          scopeId: `markup:${path ?? "frame"}:${Date.now().toString(36)}`,
        });
      } catch (e) {
        if (alive) setFailed(errText(e));
      }
    })();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  if (failed)
    return (
      <div className="absolute inset-0 z-[60] grid place-items-center bg-[#0b0c10] text-white/80" data-testid="markup-failed">
        <div className="flex flex-col items-center gap-3 text-[13px]">
          <div>Could not open the picture for marking up: {failed}</div>
          <button type="button" className="rounded-md border border-white/15 px-3 py-1 hover:bg-white/10" onClick={() => p.onClose(null)}>
            Back
          </button>
        </div>
      </div>
    );
  if (!loaded) return <div className="absolute inset-0 z-[60] bg-[#0b0c10]" data-testid="markup-loading" />;
  return <Editor key={loaded.scopeId} {...p} loaded={loaded} />;
}

function Editor(p: PictureEditorProps & { loaded: Loaded }) {
  const { img } = p.loaded;
  const W = img.naturalWidth;
  const H = img.naturalHeight;
  const path = "path" in p.source ? p.source.path : null;
  const isPng = !!path && /\.png$/i.test(path);

  // The out size follows crop and turn; the controller needs it for paste and align.
  const [opsNow, setOpsNow] = useState<PictureOps>(p.loaded.initial.ops);
  const frame = useMemo(() => outSize(W, H, opsNow), [W, H, opsNow]);
  const m = useMarkup({ scopeId: p.loaded.scopeId, title: `Mark up ${p.name}`, initial: p.loaded.initial, frame });
  const ops = m.ops;
  useEffect(() => setOpsNow(ops), [ops]);
  const content = outSize(W, H, ops);

  const [note, setNote] = useState<string | null>(null);
  const noteTimer = useRef(0);
  const say = useCallback((t: string) => {
    setNote(t);
    window.clearTimeout(noteTimer.current);
    noteTimer.current = window.setTimeout(() => setNote(null), 2600);
  }, []);
  useEffect(() => () => window.clearTimeout(noteTimer.current), []);

  // ------------------------------------------------------------ pixels
  const base = useMemo(() => basePicture(img, W, H, ops), [img, W, H, ops]);
  const baseRead = useMemo(() => {
    try {
      return base.getContext("2d", { willReadFrequently: true });
    } catch {
      return null;
    }
  }, [base]);
  const [imgV, setImgV] = useState(0);
  const cache = useMemo(() => new ImageCache(() => setImgV((v) => v + 1)), []);
  const env = useMemo(() => ({ image: cache.get, content }), [cache, content.w, content.h]); // eslint-disable-line react-hooks/exhaustive-deps

  /** The marked picture at full size (what Copy and Save write). */
  const flatten = useCallback(() => {
    const c = document.createElement("canvas");
    c.width = base.width;
    c.height = base.height;
    const g = c.getContext("2d")!;
    g.drawImage(base, 0, 0);
    for (const s of m.stateRef.current.shapes) if (!s.hidden) drawShape(g, s, env);
    return c;
  }, [base, env, m.stateRef]);

  const cv = useRef<HTMLCanvasElement | null>(null);
  useEffect(() => {
    const c = cv.current;
    if (!c) return;
    if (c.width !== base.width || c.height !== base.height) {
      c.width = base.width;
      c.height = base.height;
    }
    const g = c.getContext("2d")!;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, c.width, c.height);
    g.drawImage(base, 0, 0);
    for (const s of m.shapes) if (!s.hidden && s.id !== m.editing) drawShape(g, s, env);
  }, [base, m.shapes, m.editing, env, imgV]);

  // ------------------------------------------------------------ view (zoom and pan)
  const stage = useRef<HTMLDivElement | null>(null);
  const [area, setArea] = useState({ w: 0, h: 0 });
  const [view, setView] = useState<LayerView>({ scale: 1, ox: 0, oy: 0 });
  const fitted = useRef(true);
  useLayoutEffect(() => {
    const el = stage.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setArea({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    setArea({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, []);
  const fitView = useCallback((): LayerView => {
    const pad = 24;
    const s = Math.min(1, (area.w - pad * 2) / content.w, (area.h - pad * 2) / content.h);
    const scale = Math.max(0.02, s);
    return { scale, ox: (area.w - content.w * scale) / 2, oy: (area.h - content.h * scale) / 2 };
  }, [area.w, area.h, content.w, content.h]);
  useLayoutEffect(() => {
    if (fitted.current && area.w > 0) setView(fitView());
  }, [fitView, area.w]);
  const fit = () => {
    fitted.current = true;
    setView(fitView());
  };
  const zoomAt = (f: number, cx: number, cy: number) => {
    fitted.current = false;
    setView((v) => {
      const scale = Math.max(0.02, Math.min(32, v.scale * f));
      const k = scale / v.scale;
      return { scale, ox: cx - (cx - v.ox) * k, oy: cy - (cy - v.oy) * k };
    });
  };
  const actual = () => {
    fitted.current = false;
    setView({ scale: 1, ox: (area.w - content.w) / 2, oy: (area.h - content.h) / 2 });
  };
  const onWheel = (e: React.WheelEvent) => {
    const r = stage.current?.getBoundingClientRect();
    if (!r) return;
    if (e.shiftKey && !e.ctrlKey) {
      fitted.current = false;
      setView((v) => ({ ...v, ox: v.ox - e.deltaY - e.deltaX }));
      return;
    }
    zoomAt(Math.exp(-e.deltaY * 0.0015), e.clientX - r.left, e.clientY - r.top);
  };
  // Space+drag or a middle drag pans.
  const [space, setSpace] = useState(false);
  useEffect(() => {
    const typing = (t: EventTarget | null) => isTextField(t);
    // A button reached with Tab keeps Space for its own click; the pan hand is for the canvas.
    const dn = (e: KeyboardEvent) => e.code === "Space" && !typing(e.target) && !controlKeepsKey(e) && (e.preventDefault(), setSpace(true));
    const up = (e: KeyboardEvent) => e.code === "Space" && setSpace(false);
    const blur = () => setSpace(false);
    window.addEventListener("keydown", dn);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", blur);
    return () => {
      window.removeEventListener("keydown", dn);
      window.removeEventListener("keyup", up);
      window.removeEventListener("blur", blur);
    };
  }, []);
  const pan = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null);
  const onStageDown = (e: React.PointerEvent) => {
    if (!(e.button === 1 || (space && e.button === 0))) return;
    e.preventDefault();
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    pan.current = { x: e.clientX, y: e.clientY, ox: view.ox, oy: view.oy };
  };
  const onStageMove = (e: React.PointerEvent) => {
    const d = pan.current;
    if (!d) return;
    fitted.current = false;
    setView((v) => ({ ...v, ox: d.ox + e.clientX - d.x, oy: d.oy + e.clientY - d.y }));
  };
  const onStageUp = () => (pan.current = null);
  const pointer = useRef<[number, number] | null>(null);

  // ------------------------------------------------------------ crop, turn, mirror
  const [cropping, setCropping] = useState(!!p.startCrop);
  const [draft, setDraft] = useState<Rect | null>(ops.crop);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const startCropping = () => {
    m.setEditing(null);
    setDraft(m.stateRef.current.ops.crop);
    setCropping(true);
  };
  const applyCrop = (r: Rect | null) => {
    const o = orientedFull();
    const whole = !r || (r.x <= 0 && r.y <= 0 && r.w >= o.w && r.h >= o.h);
    const cur = m.stateRef.current;
    const next = cropEdit(cur, whole ? null : r);
    if (JSON.stringify(next.ops.crop) !== JSON.stringify(cur.ops.crop)) {
      fitted.current = true;
      m.setOps(next, whole ? "Remove the crop" : "Crop");
      say(whole ? "Whole picture" : `Cropped to ${Math.round(r!.w)} × ${Math.round(r!.h)}: Save keeps the original as it is`);
    }
    setCropping(false);
  };
  const orientedFull = () => {
    const t = m.stateRef.current.ops.turn;
    return t === 90 || t === 270 ? { w: H, h: W } : { w: W, h: H };
  };
  const turn = (dir: 1 | -1) => {
    fitted.current = true;
    m.setOps(turnEdit(m.stateRef.current, W, H, dir), dir > 0 ? "Turn right" : "Turn left");
  };
  const mirror = (axis: "x" | "y") => {
    fitted.current = true;
    m.setOps(mirrorEdit(m.stateRef.current, W, H, axis), "Mirror");
  };

  // ------------------------------------------------------------ save, copy, print
  const [saved, setSaved] = useState<string | null>(p.loaded.own);
  const lastWritten = useRef<string | null>(null);
  const [busy, setBusy] = useState(false);
  const originalPng = useRef<string | null>(null);
  const keepData = () => {
    if (!originalPng.current) {
      const c = document.createElement("canvas");
      c.width = W;
      c.height = H;
      c.getContext("2d")!.drawImage(img, 0, 0);
      originalPng.current = c.toDataURL("image/png");
    }
    const st = m.stateRef.current;
    return { scene: JSON.stringify(makeScene(W, H, st.ops, st.shapes)), base: originalPng.current };
  };
  const stem = () => {
    const st = m.stateRef.current;
    const tag = st.shapes.length ? "marked" : st.ops.crop ? "cropped" : "edited";
    return `${p.name.replace(/ \((marked|cropped|edited)\)$/, "")} (${tag})`;
  };
  const wrote = (file: string, how: string) => {
    lastWritten.current = file;
    m.markSaved();
    p.onToast?.("ok", how, file, undefined, undefined, file);
  };
  /** Saves a copy (or over our own copy). True only when the file was written: a failure never lets the editor close. */
  const save = async (): Promise<boolean> => {
    if (busy) return false;
    setBusy(true);
    try {
      const keep = keepData();
      const file = await lastshot.markupSave({ png: flatten().toDataURL("image/png"), stem: stem(), dir: p.dir ?? (path ? dirOfPath(path) : null), over: saved, ...keep });
      setSaved(file);
      wrote(file, saved ? "Saved" : "Saved as a copy (the original is unchanged)");
      return true;
    } catch (e) {
      p.onToast?.("err", "Could not save the picture", errText(e));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const saveOver = async () => {
    if (!path) return void (await save());
    if (!isPng) return say("Save over works for PNG pictures. Save makes a PNG copy; Save as picks a name.");
    let ok = false;
    try {
      ok = localStorage.getItem(OVER_OK_KEY) === "1";
    } catch {
      /* private mode */
    }
    if (!ok) {
      ok = await confirmAsk({
        title: `Save over ${stemOf(path)}?`,
        body: "The file becomes the marked picture. Lastshot keeps the original picture and the objects in its own folder, so opening it here again lets you change or remove the marks (until the file is changed elsewhere).",
        confirmLabel: "Save over it",
        dontAsk: "Don't ask again",
        onDontAsk: () => {
          try {
            localStorage.setItem(OVER_OK_KEY, "1");
          } catch {
            /* private mode */
          }
        },
      });
    }
    if (!ok) return;
    setBusy(true);
    try {
      const file = await lastshot.markupSave({ png: flatten().toDataURL("image/png"), stem: stem(), over: path, ...keepData() });
      setSaved(file);
      wrote(file, "Saved over the original");
    } catch (e) {
      p.onToast?.("err", "Could not save the picture", errText(e));
    } finally {
      setBusy(false);
    }
  };
  const saveAs = async () => {
    try {
      const file = await saveCanvasAs(flatten(), { stem: stem(), title: "Save the marked picture as" });
      if (!file) return;
      if (/\.png$/i.test(file)) {
        const keep = keepData();
        void lastshot.markupPut(file, keep.scene, keep.base).catch(() => undefined);
      }
      wrote(file, "Saved");
    } catch (e) {
      p.onToast?.("err", "Could not save the picture", errText(e));
    }
  };
  const copyPicture = async () => {
    try {
      await lastshot.copyPng(flatten().toDataURL("image/png"));
      say("Copied: paste it anywhere");
    } catch (e) {
      p.onToast?.("err", "Could not copy the picture", errText(e));
    }
  };
  const print = () => printPicture(flatten().toDataURL("image/png"));
  /** The marked picture (saved as the copy first, so the objects stay editable here) opens in the full editor. */
  const toEditor = async () => {
    if (!(await save())) return;
    const file = lastWritten.current;
    if (!file) return;
    postToEditor([file], { mode: "open" });
    await openPage("lastshot://editor");
    p.onClose(file);
  };

  // ------------------------------------------------------------ text in the picture (OCR)
  const [ocr, setOcr] = useState<OcrResult | null>(null);
  const [ocrBusy, setOcrBusy] = useState(false);
  const [hoverWord, setHoverWord] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const readText = async () => {
    if (ocr) return setOcr(null);
    setOcrBusy(true);
    try {
      const r = await lastshot.markupOcr(base.toDataURL("image/png"));
      if (!r.lines.length) say("No text found in the picture");
      else setOcr(r);
    } catch (e) {
      p.onToast?.("err", "Could not read the text", errText(e));
    } finally {
      setOcrBusy(false);
    }
  };
  const copyWord = (t: string, what = "Copied") => {
    void navigator.clipboard?.writeText(t).then(
      () => say(`${what}: “${t.length > 40 ? `${t.slice(0, 40)}…` : t}”`),
      () => say("Could not copy"),
    );
  };

  // ------------------------------------------------------------ paste (objects, pictures)
  const addPicture = useCallback(
    (src: string, at?: [number, number] | null) => {
      const pic = new Image();
      pic.onload = () => {
        if (pic.naturalWidth * pic.naturalHeight > 50_000_000) return say("That picture is too big to paste (over 50 megapixels).");
        const f = frame;
        const k = Math.min(1, (f.w * 0.8) / pic.naturalWidth, (f.h * 0.8) / pic.naturalHeight);
        const w = Math.max(1, Math.round(pic.naturalWidth * k));
        const h = Math.max(1, Math.round(pic.naturalHeight * k));
        const cx = at ? at[0] : f.w / 2;
        const cy = at ? at[1] : f.h / 2;
        const s: Shape = { id: shapeId(), kind: "image", src, x: Math.round(cx - w / 2), y: Math.round(cy - h / 2), w, h, rot: 0, color: "#ffffff", width: 0, opacity: 1 };
        m.add([s], "Paste");
        m.setTool("select");
        say(k < 1 ? "Picture pasted (made smaller to fit)" : "Picture pasted: drag it, its corners size it");
      };
      pic.onerror = () => say("That picture could not be read.");
      pic.src = src;
    },
    [frame, m, say],
  );
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if (cropping) return;
      if (isTextField(e.target)) return;
      const text = e.clipboardData?.getData("text") ?? "";
      const objs = storedFor(text);
      if (objs) {
        e.preventDefault();
        m.paste(objs, pointer.current);
        return say(`${objs.length} ${objs.length === 1 ? "object" : "objects"} pasted`);
      }
      const file = [...(e.clipboardData?.items ?? [])].find((i) => i.kind === "file" && i.type.startsWith("image/"))?.getAsFile();
      if (!file) return;
      e.preventDefault();
      if (file.size > 40 * 1024 * 1024) return say("That picture is too big to paste (over 40 MB).");
      const reader = new FileReader();
      reader.onload = () => addPicture(String(reader.result), pointer.current);
      reader.readAsDataURL(file);
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [cropping, m, addPicture, say]);

  // ------------------------------------------------------------ close
  const [asking, setAsking] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number; obj: boolean } | null>(null);
  const close = () => {
    if (m.dirty) return setAsking(true);
    p.onClose(lastWritten.current);
  };

  // ------------------------------------------------------------ keys
  const picked = () => m.selected.length > 0;
  const keymapEnter = () => {
    const s = m.shapes.find((x) => x.id === m.selected[0]);
    if (m.selected.length === 1 && s && (s.kind === "text" || s.kind === "callout") && !s.locked && s.font !== "emoji") m.setEditing(s.id);
  };
  const escape = () => {
    if (asking) return setAsking(false);
    if (ocr) return setOcr(null);
    if (more) return setMore(false);
    if (m.editing) return m.setEditing(null);
    if (m.tool !== "select") return m.setTool("select");
    if (m.selected.length) return m.setSelected([]);
    close();
  };
  const [more, setMore] = useState(false);
  const [styleOpen, setStyleOpenRaw] = useState(() => {
    try {
      return localStorage.getItem(STYLE_OPEN_KEY) !== "0";
    } catch {
      return true;
    }
  });
  const setStyleOpen = (on: boolean) => {
    setStyleOpenRaw(on);
    try {
      localStorage.setItem(STYLE_OPEN_KEY, on ? "1" : "0");
    } catch {
      /* private mode */
    }
  };
  const keymap = markupKeymap({
    undo: m.undo,
    redo: m.redo,
    tool: (t) => m.setTool(t as Tool),
    crop: startCropping,
    turn,
    mirror,
    copyPicture: () => void copyPicture(),
    copyObjects: () => void m.copyObjects().then((ok) => ok && say("Objects copied: Ctrl+V pastes them here or on another picture")),
    cutObjects: () => void m.cutObjects(),
    save: () => void save(),
    saveOver: () => void saveOver(),
    saveAs: () => void saveAs(),
    print,
    toEditor: () => void toEditor(),
    copyText: () => void readText(),
    selectAll: m.selectAll,
    duplicate: m.duplicate,
    del: m.del,
    group: m.group,
    ungroup: m.ungroup,
    distribute: m.distribute,
    lock: m.lock,
    order: m.order,
    rotate: m.rotate,
    flip: m.flip,
    nudge: m.nudge,
    fit,
    actual,
    zoom: (dir) => zoomAt(dir > 0 ? 1.25 : 0.8, area.w / 2, area.h / 2),
    enter: () => keymapEnter(),
    escape,
    picked,
  });
  useShortcuts("markup", keymap, !cropping && !asking && !menu);

  // ------------------------------------------------------------ the colour picker
  const pickColour = (pt: [number, number]) => {
    if (!baseRead) return null;
    const x = Math.floor(pt[0]);
    const y = Math.floor(pt[1]);
    if (x < 0 || y < 0 || x >= base.width || y >= base.height) return null;
    try {
      const d = baseRead.getImageData(x, y, 1, 1).data;
      return `#${[d[0], d[1], d[2]].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
    } catch {
      return null;
    }
  };

  // ------------------------------------------------------------ right-click menu
  const pasteNow = async () => {
    // The menu's Paste: objects copied here or in the snip (a picture from the clipboard pastes with Ctrl+V).
    const text = await navigator.clipboard?.readText().catch(() => "");
    const objs = storedFor(text);
    if (objs) m.paste(objs, pointer.current);
    else say("Nothing to paste here: Ctrl+V pastes a copied picture");
  };
  const row = (label: string, run: () => void, text?: string, off?: boolean): PopMenuItem => ({ label: text ?? label, key: markupKey(label) || undefined, run, off });
  const menuItems = (): PopMenuItem[] => {
    const sel = m.shapes.filter((x) => m.selected.includes(x.id));
    const grouped = sel.some((x) => x.group);
    return menu?.obj
      ? [
          row("Copy the selected objects", () => void m.copyObjects().then((ok) => ok && say("Objects copied")), "Copy"),
          row("Cut the selected objects", () => void m.cutObjects(), "Cut"),
          row("Duplicate", m.duplicate),
          row("Delete", m.del),
          "-",
          grouped ? row("Ungroup", m.ungroup) : row("Group", m.group, undefined, sel.length < 2),
          row("Bring to front", () => m.order(Infinity)),
          row("Send to back", () => m.order(-Infinity)),
          row("Lock / unlock", m.lock, sel.every((x) => x.locked) ? "Unlock" : "Lock"),
        ]
      : [
          row("Paste", () => void pasteNow(), "Paste objects"),
          row("Select all objects", m.selectAll, undefined, !m.shapes.length),
          "-",
          row("Copy the picture", () => void copyPicture()),
          row("Crop", startCropping, "Crop…"),
          row("Turn the picture right", () => turn(1)),
          row("Turn the picture left", () => turn(-1)),
          row("Mirror the picture across", () => mirror("x")),
          row("Mirror the picture down", () => mirror("y")),
          "-",
          row("Fit the picture", fit),
          row("Actual size (100 %)", actual),
          row("Zoom in", () => zoomAt(1.25, area.w / 2, area.h / 2)),
          row("Zoom out", () => zoomAt(0.8, area.w / 2, area.h / 2)),
          "-",
          row("Edit the selected text", () => keymapEnter(), "Edit the text", m.selected.length !== 1),
        ];
  };

  // ------------------------------------------------------------ UI
  const toolKey = (t: Tool) => {
    const k = SNIP_TOOL_KEYS.find((x) => x.tool === t);
    return k ? markupKey(k.label) : "";
  };
  const toolInfo = (t: Tool) => TOOLS.find((x) => x.id === t)!;
  const toolBtn = (t: Tool) => {
    const info = toolInfo(t);
    const k = toolKey(t);
    return (
      <button
        key={t}
        type="button"
        title={`${info.label}${k ? ` (${k})` : ""}`}
        aria-label={info.label}
        aria-pressed={m.tool === t}
        onClick={() => {
          m.setTool(t);
          setMore(false);
        }}
        className={cn("grid h-8 w-8 place-items-center rounded-md", m.tool === t ? "bg-[#5d72db]/30 text-white" : "text-white/70 hover:bg-white/10 hover:text-white")}
        data-testid={`markup-tool-${t}`}
      >
        <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <path d={info.icon} />
        </svg>
      </button>
    );
  };
  const btn = "grid h-8 min-w-8 place-items-center rounded-md px-1.5 text-white/75 hover:bg-white/10 hover:text-white disabled:opacity-40";
  const icon = (d: string) => (
    <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d={d} />
    </svg>
  );
  const sep = <span className="mx-1 h-5 w-px bg-white/15" />;
  const moreOn = MORE.includes(m.tool);
  const selShapes = m.shapes.filter((s) => m.selected.includes(s.id));
  const stepNext = m.shapes.filter((x) => x.kind === "step").reduce((n, x) => Math.max(n, x.n ?? 0), 0) + 1;
  const canUndo = m.scope.canUndo;
  const canRedo = m.scope.canRedo;

  return (
    <div className="absolute inset-0 z-[60] flex select-none flex-col bg-[#0b0c10] text-white" data-testid="markup-editor" data-viewer-ui onDoubleClick={(e) => e.stopPropagation()} onContextMenu={(e) => e.preventDefault()}>
      {/* The bar: back, tools, picture, history | style, text, copy, save. */}
      <div className="relative z-[5] flex min-h-11 flex-wrap items-center gap-0.5 border-b border-white/10 bg-[#16181f] px-2 py-1 text-[12px]">
        <button type="button" className={cn(btn, "gap-1 px-2")} onClick={close} title={markupTip("Step back (text, tool, selection, then close)", "Done: back to the viewer")} data-testid="markup-close">
          {icon("M10 3L5 8l5 5")}
          <span className="max-w-[160px] truncate">{p.name}</span>
        </button>
        {sep}
        {MAIN.map(toolBtn)}
        <div className="relative">
          <button type="button" className={cn(btn, moreOn && "bg-[#5d72db]/30 text-white")} onClick={() => setMore((o) => !o)} title="More tools: diamond, speech bubble, black box, magnifier, emoji, eraser, colour picker" aria-expanded={more} data-testid="markup-more">
            {moreOn ? (
              <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d={toolInfo(m.tool).icon} />
              </svg>
            ) : (
              icon("M3.5 8h.01M8 8h.01M12.5 8h.01")
            )}
            <span className="sr-only">More tools</span>
          </button>
          {more && (
            <div className="absolute left-0 top-9 z-10 flex w-max flex-col gap-0.5 rounded-lg border border-white/10 bg-[#1c1e25] p-1 shadow-2xl" onPointerDown={(e) => e.stopPropagation()}>
              {MORE.map((t) => {
                const info = toolInfo(t);
                const k = toolKey(t);
                return (
                  <button
                    key={t}
                    type="button"
                    onClick={() => {
                      m.setTool(t);
                      setMore(false);
                    }}
                    className={cn("flex items-center gap-2 rounded-md px-2 py-1 text-left text-[12px]", m.tool === t ? "bg-[#5d72db]/30" : "hover:bg-white/10")}
                    data-testid={`markup-tool-${t}`}
                  >
                    <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                      <path d={info.icon} />
                    </svg>
                    <span className="flex-1">{info.label}</span>
                    {k && <kbd className="text-[10.5px] text-white/45">{k}</kbd>}
                  </button>
                );
              })}
            </div>
          )}
        </div>
        {sep}
        <button type="button" className={cn(btn, ops.crop && "text-[#9fb0ff]")} onClick={startCropping} title={markupTip("Crop", "Crop: handles, shapes, typed size")} data-testid="markup-crop">
          {icon("M4 1.5V12h10.5M1.5 4H12v10.5")}
        </button>
        <button type="button" className={btn} onClick={() => turn(-1)} title={markupTip("Turn the picture left")} data-testid="markup-turn-left">
          {icon("M3 6.5A5 5 0 1 1 4.5 11M3 2.5v4h4")}
        </button>
        <button type="button" className={btn} onClick={() => turn(1)} title={markupTip("Turn the picture right")} data-testid="markup-turn-right">
          {icon("M13 6.5A5 5 0 1 0 11.5 11M13 2.5v4H9")}
        </button>
        <button type="button" className={btn} onClick={() => mirror("x")} title={markupTip("Mirror the picture across")} data-testid="markup-mirror">
          {icon("M8 2v12M6 4L2 8l4 4zM10 4l4 4-4 4z")}
        </button>
        {sep}
        <button type="button" className={btn} onClick={m.undo} disabled={!canUndo} title={markupTip("Undo")} data-testid="markup-undo">
          {icon("M5 4L2 7l3 3M2 7h7.5a4 4 0 0 1 0 8H7")}
        </button>
        <button type="button" className={btn} onClick={m.redo} disabled={!canRedo} title={markupTip("Redo")} data-testid="markup-redo">
          {icon("M11 4l3 3-3 3M14 7H6.5a4 4 0 0 0 0 8H9")}
        </button>
        <div className="flex-1" />
        <button type="button" className={cn(btn, styleOpen && !cropping && "bg-white/10 text-white")} onClick={() => setStyleOpen(!styleOpen)} title="Style and arrange: colour, width, fill, line, corners, order, align, group" aria-pressed={styleOpen && !cropping} data-testid="markup-style">
          {icon("M8 2a6 6 0 1 0 0 12c1 0 1.5-.7 1.2-1.5-.4-1 .3-1.8 1.3-1.8H12a2 2 0 0 0 2-2A6 6 0 0 0 8 2zM5 7h.01M8 4.8h.01M11 7h.01")}
        </button>
        <button type="button" className={cn(btn, ocr && "bg-white/10 text-white")} onClick={() => void readText()} disabled={ocrBusy} title={markupTip("Copy the text in it", "Text in the picture: click a word to copy it")} data-testid="markup-ocr">
          {icon("M2.5 4V2.5H4M12 2.5h1.5V4M13.5 12v1.5H12M4 13.5H2.5V12M5.5 5.5h5M8 5.5v5")}
        </button>
        <button type="button" className={btn} onClick={print} title={markupTip("Print")} data-testid="markup-print">
          {icon("M4.5 6V2.5h7V6M4.5 11.5h-2v-5h11v5h-2M4.5 9.5h7v4h-7z")}
        </button>
        <button type="button" className={cn(btn, "gap-1 px-2")} onClick={() => void copyPicture()} title={markupTip("Copy the picture", "Copy the marked picture")} data-testid="markup-copy">
          {icon("M5.5 5.5h8v8h-8zM10.5 5.5v-3h-8v8h3")}
          <span className="@max-[700px]:hidden">Copy</span>
        </button>
        <SaveButton
          busy={busy}
          savedOwn={!!saved}
          canOver={!!path}
          onSave={() => void save()}
          onSaveOver={() => void saveOver()}
          onSaveAs={() => void saveAs()}
          onEditor={() => void toEditor()}
        />
      </div>

      <div className="relative flex min-h-0 flex-1">
        {/* The picture, the objects, and the pointer layer. */}
        <div
          ref={stage}
          className="relative min-w-0 flex-1 overflow-hidden bg-[#0b0c10]"
          style={{ cursor: space ? (pan.current ? "grabbing" : "grab") : undefined }}
          onWheel={onWheel}
          onPointerDownCapture={onStageDown}
          onPointerMove={(e) => {
            onStageMove(e);
            const r = stage.current?.getBoundingClientRect();
            if (r) pointer.current = [(e.clientX - r.left - view.ox) / view.scale, (e.clientY - r.top - view.oy) / view.scale];
          }}
          onPointerUp={onStageUp}
          onPointerLeave={() => (pointer.current = null)}
          onContextMenu={(e) => {
            e.preventDefault();
            if (!cropping) setMenu({ x: e.clientX, y: e.clientY, obj: false });
          }}
          data-testid="markup-stage"
        >
          <div
            className="pointer-events-none absolute shadow-[0_0_0_1px_rgba(255,255,255,0.08),0_8px_40px_rgba(0,0,0,0.6)]"
            style={{
              left: view.ox,
              top: view.oy,
              width: content.w * view.scale,
              height: content.h * view.scale,
              backgroundImage: "conic-gradient(#2a2c33 25%, #1f2127 0 50%, #2a2c33 0 75%, #1f2127 0)",
              backgroundSize: "16px 16px",
            }}
          >
            <canvas ref={cv} className="block h-full w-full" style={{ imageRendering: view.scale >= 2 ? "pixelated" : "auto" }} data-testid="markup-canvas" />
          </div>
          {hoverWord && (
            <div
              className="pointer-events-none absolute rounded-sm ring-2 ring-[#ffc53d]"
              style={{ left: view.ox + hoverWord.x * view.scale - 2, top: view.oy + hoverWord.y * view.scale - 2, width: hoverWord.w * view.scale + 4, height: hoverWord.h * view.scale + 4 }}
            />
          )}
          <div className="absolute inset-0" style={{ pointerEvents: space ? "none" : "auto" }}>
            <AnnotationLayer
              className="absolute inset-0"
              keyFor={markupKey}
              shapes={m.shapes}
              content={content}
              view={view}
              tool={m.tool}
              style={m.style}
              selected={m.selected}
              onSelect={m.setSelected}
              onChange={(changed, commit, label) => {
                const by = new Map(changed.map((x) => [x.id, x]));
                m.setShapes(
                  m.stateRef.current.shapes.map((x) => by.get(x.id) ?? x),
                  commit ? "end" : "live",
                  label || "Edit",
                );
              }}
              onCreate={(s) => m.add([s], "Add")}
              onAdd={(list) => m.add(list, "Duplicate")}
              onDelete={(ids) => {
                const set = new Set(ids);
                m.setShapes(
                  m.stateRef.current.shapes.filter((x) => !set.has(x.id)),
                  "once",
                  "Delete",
                );
                m.setSelected([]);
              }}
              editing={m.editing}
              setEditing={m.setEditing}
              nextStep={stepNext}
              penTarget={(m.tool === "pen" || m.tool === "highlight") && m.selected.length === 1 && m.shapes.find((x) => x.id === m.selected[0])?.kind === m.tool ? m.selected[0] : null}
              onToolDone={() => m.setTool("select")}
              onEmptyDoubleClick={() => (fitted.current ? actual() : fit())}
              onRevert={m.revert}
              onContext={(e, id) => {
                e.preventDefault();
                e.stopPropagation();
                if (!m.selected.includes(id)) m.setSelected([id]);
                setMenu({ x: e.clientX, y: e.clientY, obj: true });
              }}
              altDuplicates
              pickColour={pickColour}
              onPickColour={(hex) => {
                m.setStyle({ color: hex });
                if (m.selected.length) m.patch(() => ({ color: hex }), "once", "Colour");
                void navigator.clipboard?.writeText(hex).catch(() => undefined);
                say(`Colour ${hex} picked (and copied)`);
              }}
            />
          </div>
          <div className="pointer-events-none absolute bottom-2 left-2 flex items-center gap-2 rounded-md bg-black/60 px-2 py-0.5 text-[11px] text-white/70" data-testid="markup-status">
            <span>
              {content.w} × {content.h}
            </span>
            <span>{Math.round(view.scale * 100)} %</span>
            {selShapes.length > 1 && <span>{selShapes.length} selected</span>}
            {m.dirty && <span className="text-[#ffc53d]">not saved</span>}
          </div>
          {note && (
            <div className="pointer-events-none absolute bottom-10 left-1/2 -translate-x-1/2 rounded-md bg-black/80 px-3 py-1 text-[12px] text-white" role="status" data-testid="markup-note">
              {note}
            </div>
          )}
        </div>

        {styleOpen && !cropping && (
          <div className="w-[260px] shrink-0 overflow-y-auto border-l border-white/10 bg-[#16181f] p-3 @max-[640px]:hidden" onPointerDown={(e) => e.stopPropagation()} data-testid="markup-style-panel">
            <div className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-white/45">{selShapes.length ? `${selShapes.length === 1 ? "Selected object" : `${selShapes.length} objects`}` : `New ${toolInfo(m.tool).label.toLowerCase().split(":")[0]}`}</div>
            <StyleControls
              keyFor={markupKey}
              selected={selShapes}
              style={m.style}
              onStyle={m.setStyle}
              tool={m.tool}
              onPatch={(fn, commit, label) => m.patch(fn, commit ? "end" : "live", label)}
              arrange={{
                flip: m.flip,
                rotate: m.rotate,
                duplicate: m.duplicate,
                remove: m.del,
                order: m.order,
                lock: m.lock,
                align: m.alignTo,
                distribute: m.distribute,
                group: m.group,
                ungroup: m.ungroup,
              }}
            />
            {selShapes.some((s) => IS_LINE(s.kind)) && <div className="mt-3 text-[11px] leading-snug text-white/45">Drag the middle dot to bend a line. Drop an arrow's end on an object to tie it there (Ctrl: no tie).</div>}
          </div>
        )}

        {ocr && (
          <div className="absolute right-2 top-2 z-[6] flex max-h-[70%] w-[300px] flex-col rounded-xl border border-white/10 bg-[#1c1e25]/95 shadow-2xl" onPointerDown={(e) => e.stopPropagation()} data-testid="markup-ocr-panel">
            <div className="flex items-center gap-2 border-b border-white/10 px-3 py-2 text-[12px]">
              <span className="flex-1 font-semibold">Text in the picture</span>
              <button type="button" className="rounded-md border border-white/15 px-2 py-0.5 hover:bg-white/10" onClick={() => copyWord(ocr.lines.map((l) => l.text).join("\n"), "All text copied")} data-testid="markup-ocr-all">
                Copy all
              </button>
              <CloseX onClick={() => setOcr(null)} className="h-6 w-6 text-white/70" testid="markup-ocr-x" />
            </div>
            <div className="min-h-0 overflow-y-auto p-2 text-[12.5px] leading-relaxed">
              {ocr.lines.map((l, i) => (
                <div key={i} className="group mb-1 flex flex-wrap items-baseline gap-x-0.5">
                  {l.words.map((w, j) => (
                    <button
                      key={j}
                      type="button"
                      className="rounded px-0.5 hover:bg-[#ffc53d]/25"
                      title="Copy this word"
                      onMouseEnter={() => setHoverWord(w)}
                      onMouseLeave={() => setHoverWord(null)}
                      onClick={() => copyWord(w.text)}
                    >
                      {w.text}
                    </button>
                  ))}
                  <button type="button" className="ml-1 rounded px-1 text-[10.5px] text-white/40 opacity-0 hover:text-white group-hover:opacity-100" title="Copy the whole line" onClick={() => copyWord(l.text, "Line copied")}>
                    line
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        {cropping && (
          <CropBox
            size={orientedFull()}
            value={draft}
            title="Crop the picture"
            paint={(c) => {
              const o = orient(img, W, H, m.stateRef.current.ops);
              c.getContext("2d")?.drawImage(o, 0, 0, c.width, c.height);
            }}
            onChange={(r) => {
              // Read by onDone right after (CropBox applies, then ends): the ref must not wait for a render.
              draftRef.current = r;
              setDraft(r);
            }}
            onDone={() => applyCrop(draftRef.current)}
            onCancel={() => {
              setDraft(m.stateRef.current.ops.crop);
              setCropping(false);
            }}
          />
        )}
      </div>

      {menu && <PopMenu at={menu} label={menu.obj ? "Object" : "Picture"} items={menuItems()} onClose={() => setMenu(null)} />}
      {asking && (
        <div className="absolute inset-0 z-[70] grid place-items-center bg-black/50" data-testid="markup-unsaved">
          <div className="w-[360px] rounded-xl border border-white/10 bg-[#1c1e25] p-4 shadow-2xl">
            <div className="mb-1 text-[14px] font-semibold">Keep your marks?</div>
            <div className="mb-4 text-[12.5px] text-white/65">The changes are not saved yet. Save writes a copy; the original stays as it is.</div>
            <div className="flex justify-end gap-2 text-[12.5px]">
              <button type="button" className="rounded-md px-3 py-1 text-white/75 hover:bg-white/10" onClick={() => setAsking(false)}>
                Keep editing
              </button>
              <button type="button" className="rounded-md border border-white/15 px-3 py-1 hover:bg-white/10" onClick={() => p.onClose(lastWritten.current)} data-testid="markup-discard">
                Close without saving
              </button>
              <button
                type="button"
                className="rounded-md bg-[#5d72db] px-3 py-1 font-semibold hover:bg-[#6e82e6]"
                autoFocus
                onClick={() => {
                  setAsking(false);
                  // Close only after the file is written; on a failure the marks stay and the toast says why.
                  void save().then((ok) => ok && p.onClose(lastWritten.current));
                }}
                data-testid="markup-save-close"
              >
                Save and close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );

}

/** Save (a copy, or over our own copy), with Save over and Save as one click away. */
function SaveButton(p: { busy: boolean; savedOwn: boolean; canOver: boolean; onSave: () => void; onSaveOver: () => void; onSaveAs: () => void; onEditor: () => void }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const off = () => setOpen(false);
    window.addEventListener("pointerdown", off);
    return () => window.removeEventListener("pointerdown", off);
  }, [open]);
  const item = (label: string, tip: string, run: () => void, testid: string) => (
    <button
      type="button"
      className="flex w-full items-center gap-3 rounded-md px-2 py-1 text-left hover:bg-white/10"
      onPointerDown={(e) => e.stopPropagation()}
      onClick={() => {
        setOpen(false);
        run();
      }}
      data-testid={testid}
    >
      <span className="flex-1">{label}</span>
      <kbd className="text-[10.5px] text-white/45">{tip}</kbd>
    </button>
  );
  return (
    <div className="relative ml-0.5 flex">
      <button
        type="button"
        disabled={p.busy}
        className="rounded-l-md bg-[#5d72db] px-3 py-1 text-[12px] font-semibold text-white hover:bg-[#6e82e6] disabled:opacity-60"
        onClick={p.onSave}
        title={markupTip("Save", p.savedOwn ? "Save (updates the marked copy)" : "Save a marked copy next to the original (the original stays as it is)")}
        data-testid="markup-save"
      >
        {p.busy ? "Saving…" : "Save"}
      </button>
      <button type="button" className="rounded-r-md border-l border-white/20 bg-[#5d72db] px-1.5 text-white hover:bg-[#6e82e6]" onClick={() => setOpen((o) => !o)} onPointerDown={(e) => e.stopPropagation()} aria-label="More ways to save" aria-expanded={open} data-testid="markup-save-more">
        <svg viewBox="0 0 16 16" className="h-3 w-3 fill-none stroke-current" strokeWidth="1.8">
          <path d="M4 6l4 4 4-4" />
        </svg>
      </button>
      {open && (
        <div className="absolute right-0 top-9 z-10 w-[250px] rounded-lg border border-white/10 bg-[#1c1e25] p-1 text-[12px] shadow-2xl">
          {item(p.savedOwn ? "Save" : "Save a copy", markupKey("Save"), p.onSave, "markup-save-copy")}
          {p.canOver && item("Save over the original", markupKey("Save over the original"), p.onSaveOver, "markup-save-over")}
          {item("Save as…", markupKey("Save as"), p.onSaveAs, "markup-save-as")}
          <div className="my-1 h-px bg-white/10" />
          {item("Save and open in the full editor", markupKey("Open in the full editor"), p.onEditor, "markup-to-editor")}
        </div>
      )}
    </div>
  );
}
