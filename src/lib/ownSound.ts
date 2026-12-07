/**
 * Lastshot's own volume and mute as Windows has them (the "Lastshot" row of the Windows mixer): one
 * truth, read and written through the app's sound commands. `null` where the app has no such session
 * (a browser preview, an older build): the row then shows no volume.
 */
import { isTauri } from "./bridge";

export interface OwnSound {
  volume: number;
  mute: boolean;
  /** Lastshot's output as Windows names it (its endpoint id); "" = Windows' default. */
  output?: string;
  outputName?: string;
}
type Tauri = { core: { invoke: <T>(c: string, a?: Record<string, unknown>) => Promise<T> }; event: { listen: <T>(e: string, h: (e: { payload: T }) => void) => Promise<() => void> } };
const t = (): Tauri | null => (isTauri() ? ((window as unknown as { __TAURI__?: Tauri }).__TAURI__ ?? null) : null);

export async function getOwnSound(): Promise<OwnSound | null> {
  try {
    return (await t()?.core.invoke<OwnSound>("lastshot_sound_get")) ?? null;
  } catch {
    return null;
  }
}
export async function setOwnSound(p: Partial<OwnSound>): Promise<OwnSound | null> {
  try {
    return (await t()?.core.invoke<OwnSound>("lastshot_sound_set", p)) ?? null;
  } catch {
    return null;
  }
}
/** A change made in Windows' mixer (or by another window) arrives here. */
export function onOwnSound(cb: (s: OwnSound) => void): () => void {
  let off: (() => void) | undefined;
  let gone = false;
  void t()
    ?.event.listen<OwnSound>("lastshot://own-sound", (e) => cb(e.payload))
    .then((f) => (gone ? f() : (off = f)))
    .catch(() => undefined);
  return () => {
    gone = true;
    off?.();
  };
}

/** Windows' remembered output for one program Lastshot runs on (read only). */
export interface OwnRoute {
  exe: string;
  kind: "lastshot" | "windowRuntime" | string;
  output: string | null;
  outputName: string;
  mic: string | null;
  micName: string;
  sharedWith: string[];
  error: string;
}
export interface SelfReport {
  watching: boolean;
  routes: OwnRoute[];
  staleRoutes: boolean;
  unnamed: number;
  streams: { stream: string; hidden: boolean; detail: string }[];
}
/** How Lastshot's sound stands in Windows (null where the app cannot say). */
export async function getSelfReport(): Promise<SelfReport | null> {
  try {
    return (await t()?.core.invoke<SelfReport>("audio_self_report")) ?? null;
  } catch {
    return null;
  }
}
/** Clears the output and microphone Windows remembers for Lastshot's programs (the user's click; a test copy refuses). */
export async function resetStaleRoutes(): Promise<{ cleared: string[]; failed: string[] }> {
  const api = t();
  if (!api) throw new Error("Only the Lastshot app can change this");
  return api.core.invoke<{ cleared: string[]; failed: string[] }>("reset_stale_routes");
}
