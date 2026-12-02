import { useSyncExternalStore } from "react";
import GifDialog from "./GifDialog";
import CompareView from "./CompareView";
import { compareStore } from "../lib/compareUi";
import { gifAskStore } from "../lib/shareUi";

type Toast = Parameters<typeof GifDialog>[0]["onToast"];

/** Shows the window's one pending Share dialog (mount once, next to the other hosts). */
export default function ShareHost({ onToast }: { onToast: Toast }) {
  const gif = useSyncExternalStore(gifAskStore.subscribe, gifAskStore.get, gifAskStore.get);
  const cmp = useSyncExternalStore(compareStore.subscribe, compareStore.get, compareStore.get);
  if (cmp) return <CompareView key={`${cmp.a}|${cmp.b}`} ask={cmp} onClose={compareStore.close} />;
  if (!gif) return null;
  return <GifDialog key={`${gif.path}:${gif.start}`} ask={gif} onClose={gifAskStore.close} onToast={onToast} />;
}
