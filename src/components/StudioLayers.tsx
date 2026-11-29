import { useEffect, useRef, useState } from "react";
import { assetUrl, lastshot } from "../lib/bridge";
import { type Layer, LAYERS_KEY, loadLayers } from "../lib/studio";
import { clockTime } from "./ControlBar";
import { explainError } from "../lib/errors";
import { openWindowsPage } from "../lib/errorFixes";

/**
 * One layer, sized in container units so the same code draws the small
 * preview in Studio and the full-screen layer window.
 */
export function LayerView({
  layer,
  recordingSeconds,
  imageUrl,
  noCamera,
}: {
  layer: Layer;
  recordingSeconds: number | null;
  imageUrl?: string;
  /** Show a placeholder instead of opening the camera (Studio's editor:
   * the recorder itself uses the camera). */
  noCamera?: boolean;
}) {
  const l = layer;
  const textStyle = {
    fontSize: `${(l.fontSize ?? 0.05) * 100}cqh`,
    color: l.color ?? "#fff",
    background: l.box ? "rgba(0,0,0,0.55)" : undefined,
    padding: l.box ? "0.25em 0.5em" : undefined,
    borderRadius: l.box ? "0.3em" : undefined,
    textShadow: l.box ? undefined : "0 0.04em 0.15em rgba(0,0,0,0.8)",
    fontFamily: '"Segoe UI", system-ui, sans-serif',
    fontWeight: 700,
    lineHeight: 1.2,
    whiteSpace: "pre" as const,
    display: "inline-block",
  };
  if (l.kind === "text") return l.text?.trim() ? <div style={textStyle}>{l.text}</div> : null;
  if (l.kind === "clock") return <Clock style={textStyle} />;
  if (l.kind === "timer")
    return (
      <div style={textStyle}>
        <span style={{ color: "#ff5a5f" }}>● </span>
        {recordingSeconds != null ? clockTime(recordingSeconds) : "0:00"}
      </div>
    );
  const radius = l.shape === "circle" ? "50%" : l.shape === "rounded" ? "6%" : 0;
  const frame = {
    width: "100%",
    aspectRatio: `1 / ${l.aspect}`,
    borderRadius: radius,
    overflow: "hidden" as const,
    boxShadow: l.border ? "0 0 0 0.25cqh rgba(255,255,255,0.9), 0 0.5cqh 2cqh rgba(0,0,0,0.5)" : undefined,
  };
  if (l.kind === "webcam" && noCamera)
    return (
      <div style={{ ...frame, background: "#1b1d24", display: "grid", placeItems: "center", color: "#aab", fontSize: "1.6cqh", fontFamily: "sans-serif" }}>Webcam</div>
    );
  if (l.kind === "webcam") return <Webcam layer={l} style={frame} />;
  return (
    <div style={frame}>
      <img src={imageUrl ?? (l.path ? assetUrl(l.path) : "")} alt="" draggable={false} style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} />
    </div>
  );
}

function Clock({ style }: { style: React.CSSProperties }) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(t);
  }, []);
  return <div style={style}>{now.toLocaleTimeString()}</div>;
}

function Webcam({ layer, style }: { layer: Layer; style: React.CSSProperties }) {
  const ref = useRef<HTMLVideoElement | null>(null);
  // The app's camera words (lib/errors.ts) and whether Windows' privacy page is the fix.
  const [error, setError] = useState<{ text: string; privacy: boolean } | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let stream: MediaStream | null = null;
    let alive = true;
    const start = async () => {
      try {
        const s = await navigator.mediaDevices.getUserMedia({
          video: layer.deviceId ? { deviceId: { exact: layer.deviceId }, width: 1280, height: 720 } : { width: 1280, height: 720 },
          audio: false,
        });
        if (!alive) {
          s.getTracks().forEach((t) => t.stop());
          return;
        }
        stream = s;
        setError(null);
        if (ref.current) ref.current.srcObject = s;
      } catch (e) {
        const ex = explainError(e instanceof Error ? `${e.name}: ${e.message}` : e, { context: "camera" });
        setError({ text: ex.kind === "other" ? "The camera did not start. Try again, or pick another in the layer's settings." : ex.text, privacy: ex.fixes.includes("camera-privacy") });
      }
    };
    void start();
    return () => {
      alive = false;
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, [layer.deviceId, attempt]);
  return (
    <div style={{ ...style, background: "#111" }}>
      {error ? (
        <div style={{ display: "grid", placeItems: "center", alignContent: "center", gap: "0.8cqh", height: "100%", padding: "1cqh", textAlign: "center", color: "#e5e7eb", fontSize: "1.8cqh", fontFamily: "sans-serif" }}>
          <span>{error.text}</span>
          <span style={{ display: "flex", flexWrap: "wrap", justifyContent: "center", gap: "0.6cqh" }}>
          <button
            type="button"
            onClick={() => {
              setError(null);
              setAttempt((n) => n + 1);
            }}
            style={{ pointerEvents: "auto", cursor: "pointer", border: "1px solid rgba(255,255,255,0.35)", background: "rgba(255,255,255,0.1)", color: "inherit", borderRadius: "0.6cqh", padding: "0.4cqh 1.4cqh", fontSize: "inherit" }}
          >
            Try again
          </button>
          {error.privacy && (
            <button
              type="button"
              onClick={() => void openWindowsPage("camera").catch(() => undefined)}
              style={{ pointerEvents: "auto", cursor: "pointer", border: "1px solid rgba(255,255,255,0.35)", background: "transparent", color: "inherit", borderRadius: "0.6cqh", padding: "0.4cqh 1.4cqh", fontSize: "inherit" }}
            >
              Open camera privacy
            </button>
          )}
          </span>
        </div>
      ) : (
        <video
          ref={ref}
          autoPlay
          muted
          playsInline
          style={{ width: "100%", height: "100%", objectFit: "cover", transform: layer.mirror ? "scaleX(-1)" : undefined, display: "block" }}
        />
      )}
    </div>
  );
}

/** Live recording seconds from the backend (null when not recording). */
export function useRecordingSeconds(): number | null {
  const [base, setBase] = useState<{ s: number; at: number; paused: boolean } | null>(null);
  const [, tick] = useState(0);
  useEffect(() => {
    const apply = (b: Awaited<ReturnType<typeof lastshot.getBarState>>) =>
      setBase(b.recording ? { s: b.recording.seconds, at: Date.now(), paused: b.recording.paused } : null);
    void lastshot.getBarState().then(apply).catch(() => undefined);
    const off = lastshot.onRecording(apply);
    const t = setInterval(() => tick((x) => x + 1), 500);
    return () => {
      void off.then((f) => f());
      clearInterval(t);
    };
  }, []);
  if (!base) return null;
  return base.paused ? base.s : base.s + (Date.now() - base.at) / 1000;
}

/** The layer window: transparent, click-through, over the recorded screen. */
export default function SceneWindow() {
  const [layers, setLayers] = useState(loadLayers);
  const secs = useRecordingSeconds();
  useEffect(() => {
    document.documentElement.style.background = "transparent";
    document.body.style.background = "transparent";
    const onStorage = (e: StorageEvent) => {
      if (e.key === LAYERS_KEY) setLayers(loadLayers());
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);
  return (
    <div style={{ position: "fixed", inset: 0, containerType: "size", overflow: "hidden", pointerEvents: "none" }}>
      {layers
        .filter((l) => l.visible)
        .map((l) => (
          <div key={l.id} style={{ position: "absolute", left: `${l.x * 100}%`, top: `${l.y * 100}%`, width: l.kind === "image" || l.kind === "webcam" ? `${l.w * 100}%` : undefined, opacity: l.opacity }}>
            <LayerView layer={l} recordingSeconds={secs} />
          </div>
        ))}
    </div>
  );
}
