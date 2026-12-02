import { useState, useSyncExternalStore } from "react";
import ConfirmDialog from "./ConfirmDialog";
import { confirmStore } from "../lib/confirm";

/** Shows the window's one pending `confirmAsk` question (mount once per window). */
export default function ConfirmHost() {
  const ask = useSyncExternalStore(confirmStore.subscribe, confirmStore.get, confirmStore.get);
  const [skip, setSkip] = useState(false);
  if (!ask) return null;
  return (
    <ConfirmDialog
      title={ask.title}
      body={ask.body}
      confirmLabel={ask.confirmLabel}
      danger={ask.danger}
      dontAsk={ask.dontAsk ? { label: ask.dontAsk, checked: skip, onChange: setSkip } : undefined}
      onConfirm={() => {
        confirmStore.answer(true, skip);
        setSkip(false);
      }}
      onCancel={() => {
        confirmStore.answer(false);
        setSkip(false);
      }}
    />
  );
}
