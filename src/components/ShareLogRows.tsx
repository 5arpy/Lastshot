import { useSyncExternalStore } from "react";
import { clearSharingLog, setSharingLog, sharedCount, sharingLog, sharingLogOn } from "../lib/shareLog";
import { Row, Toggle } from "./ui";
import { recordStore } from "../lib/history/ops";

/** Settings: the private "not shared yet" note (which clips you copied, shared, dragged out or exported). */
export default function ShareLogRows() {
  useSyncExternalStore(sharingLog.subscribe, sharingLog.version, sharingLog.version);
  const on = sharingLogOn();
  return (
    <>
      <Row label="Remember what I shared" defaultText="On" hint="Lets Clips show only the clips you have not shared yet. It is a private note on this PC (a file path and a time), never sent anywhere.">
        <Toggle on={on} onClick={() => recordStore("share", "Remember what I shared", { on }, { on: !on }, (p) => setSharingLog(p.on !== false))} label="Remember what I shared" />
      </Row>
      <Row label="Clear the note" hint={`${sharedCount()} clip${sharedCount() === 1 ? "" : "s"} noted. Clearing makes every clip "not shared yet" again.`}>
        <button type="button" onClick={clearSharingLog} disabled={!sharedCount()} className="rounded-lg border border-line bg-surface-2 px-3 py-1.5 text-[12px] font-medium text-ink-2 hover:text-ink disabled:opacity-40">
          Clear
        </button>
      </Row>
    </>
  );
}
