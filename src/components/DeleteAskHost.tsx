import { useSyncExternalStore } from "react";
import PermanentDelete from "./PermanentDelete";
import { deleteAsk } from "../lib/safeDelete";
import { baseOf } from "../lib/permDelete";

/** The window's one "delete for good?" question for items without a Recycle Bin (see lib/safeDelete.ts). */
export default function DeleteAskHost() {
  const ask = useSyncExternalStore(deleteAsk.subscribe, deleteAsk.get, deleteAsk.get);
  if (!ask) return null;
  return <PermanentDelete names={ask.paths.map(baseOf)} reason={ask.reason} onConfirm={() => deleteAsk.answer(true)} onCancel={() => deleteAsk.answer(false)} />;
}
