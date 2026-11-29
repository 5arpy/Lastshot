import { useEffect, useState } from "react";
import { Choice, Row, Toggle } from "./ui";
import { onPrefsChange, useViewerPrefs } from "../viewer/prefs";
import { readResumeMode, writeResumeMode, type ResumeMode } from "../viewer/resume";
import { modulePrefs, useModulePrefs } from "../fileview/prefs";

/** Settings → App: how the viewer (video, audio, pictures) behaves. The viewer's own menus change the same values. */
export default function ViewerRows() {
  const [prefs, setPrefs] = useViewerPrefs();
  const mp = useModulePrefs();
  const [resume, setResume] = useState<ResumeMode>(readResumeMode);
  useEffect(() => onPrefsChange(() => setResume(readResumeMode())), []);
  return (
    <>
      <Row
        label="Viewer: pick up where you left off"
        hint="Files over a minute remember their place. Ask shows a small “Resume from 1:23” offer while the file plays; Always jumps there; Never starts at the beginning."
      >
        <Choice
          options={[
            { value: "ask", label: "Ask" },
            { value: "always", label: "Always" },
            { value: "never", label: "Never" },
          ]}
          value={resume}
          onPick={(v) => {
            setResume(v as ResumeMode);
            writeResumeMode(v as ResumeMode);
          }}
        />
      </Row>
      <Row label="Viewer: play when a file opens" hint="Off: files open paused on their first frame.">
        <Toggle on={prefs.autoplay} onClick={() => setPrefs({ autoplay: !prefs.autoplay })} label="Play when a file opens" />
      </Row>
      <Row label="Viewer: keep the pitch when the speed changes" hint="On: faster or slower playback keeps voices natural. Off: the pitch follows the speed.">
        <Toggle on={prefs.keepPitch} onClick={() => setPrefs({ keepPitch: !prefs.keepPitch })} label="Keep the pitch when the speed changes" />
      </Row>
      <Row label="Viewer: keep the screen awake while a video plays" hint="Stops the display from sleeping or the screen saver from starting during a video. Sound files don't need it.">
        <Toggle on={prefs.keepAwake} onClick={() => setPrefs({ keepAwake: !prefs.keepAwake })} label="Keep the screen awake while a video plays" />
      </Row>
      <Row label="Viewer: after Delete" hint="What the viewer shows once the file it showed is deleted (to the Recycle Bin, or for good after you said yes). With the last file gone it closes either way (opened from Files in the same tab: back to Files).">
        <Choice
          options={[
            { value: "next", label: "The next file" },
            { value: "close", label: "Close the viewer" },
          ]}
          value={prefs.afterDelete}
          onPick={(v) => setPrefs({ afterDelete: v === "close" ? "close" : "next" })}
        />
      </Row>
      <Row label="Viewer: show the time left" hint="The time label counts down (-1:23) instead of showing the total length. Click the label in the viewer to switch quickly.">
        <Toggle on={prefs.remaining} onClick={() => setPrefs({ remaining: !prefs.remaining })} label="Show the time left" />
      </Row>
      <Row label="Viewer: the sound wave on the seek bar" hint="The bar shows the clip's sound, so shots and voices are easy to find (Ctrl+Shift+Right jumps to the next loud moment). Songs always show it.">
        <Toggle on={prefs.wave} onClick={() => setPrefs({ wave: !prefs.wave })} label="The sound wave on the seek bar" />
      </Row>
      <Row label="Viewer: the wheel on a paused clip steps frames" hint="On: with the clip paused and not zoomed in, the wheel and a sideways drag on the picture go frame by frame; Ctrl+wheel zooms. Off: the wheel zooms, as on a picture (Ctrl+wheel steps frames).">
        <Toggle on={prefs.pausedWheel === "frames"} onClick={() => setPrefs({ pausedWheel: prefs.pausedWheel === "frames" ? "zoom" : "frames" })} label="The wheel on a paused clip steps frames" />
      </Row>
      <Row label="Viewer: wheel up on the seek bar goes later" hint="Off (the default, like a timeline): wheel down goes later. On: wheel up goes later, like mpv.">
        <Toggle on={prefs.wheelUpLater} onClick={() => setPrefs({ wheelUpLater: !prefs.wheelUpLater })} label="Wheel up on the seek bar goes later" />
      </Row>
      <Row label="Files: open files in the same tab" hint="Double-click or Enter in Files shows the file right there; Esc or Back returns to the folder where you were. Off: files open in the viewer tab. Middle-click always opens a new tab.">
        <Toggle on={mp.openInPlace} onClick={() => modulePrefs.set({ openInPlace: !mp.openInPlace })} label="Open files in the same tab" />
      </Row>
      <Row label="Files: songs and pictures open in" hint="Double-click on a song, a picture or a video that is not a clip (MKV and others). Lastshot's viewer plays them with their folder as the list; or Windows opens them in their default app. Clips always open in Lastshot.">
        <Choice
          options={[
            { value: "viewer", label: "Lastshot's viewer" },
            { value: "app", label: "Their default app" },
          ]}
          value={mp.openOthers}
          onPick={(v) => modulePrefs.set({ openOthers: v === "app" ? "app" : "viewer" })}
        />
      </Row>
      <Row label="Viewer: side panel" hint="The folder of the file on show (as in Files) and the playlist, beside the picture. P shows or hides it; drag its edge to size it.">
        <Choice
          options={[
            { value: "right", label: "On the right" },
            { value: "left", label: "On the left" },
            { value: "off", label: "Hidden" },
          ]}
          value={mp.side.open ? mp.side.dock : "off"}
          onPick={(v) => modulePrefs.setSide(v === "off" ? { open: false } : { open: true, dock: v === "left" ? "left" : "right" })}
        />
      </Row>
      <Row label="Viewer: the folder follows the file on show" hint="When the next file is in another folder, the side panel's Folder tab goes there too (unless you browsed somewhere else in it).">
        <Toggle on={mp.side.follow} onClick={() => modulePrefs.setSide({ follow: !mp.side.follow })} label="The folder follows the file" />
      </Row>
      <Row label="Lists: pictures on rows" hint="A small picture on each row of Files' details, the side panel's folder and the playlist. Ctrl + mouse wheel over a list changes its size.">
        <Toggle
          on={mp.lists.files.thumbs === "always" || mp.lists.browse.thumbs === "always" || mp.lists.queue.thumbs === "always"}
          onClick={() => {
            const on = !(mp.lists.files.thumbs === "always" || mp.lists.browse.thumbs === "always" || mp.lists.queue.thumbs === "always");
            for (const k of ["files", "browse", "queue"] as const) modulePrefs.setList(k, { thumbs: on ? "always" : "off" });
          }}
          label="Pictures on rows"
        />
      </Row>
      <Row label="Lists: long names" hint="Where a name too long for its column is cut. The middle keeps both the start and the end (dates and times). Hover a row to read the whole name.">
        <Choice
          options={[
            { value: "middle", label: "Cut the middle" },
            { value: "end", label: "Cut the end" },
            { value: "start", label: "Cut the start" },
          ]}
          value={mp.lists.queue.names}
          onPick={(v) => {
            const names = v === "end" ? "end" : v === "start" ? "start" : "middle";
            for (const k of ["files", "browse", "queue"] as const) modulePrefs.setList(k, { names });
          }}
        />
      </Row>
      <Row label="Lists: reset columns and view" hint="Columns, widths, row pictures and the side panel back to how they came.">
        <button type="button" className="rounded-md border border-line px-2.5 py-1 text-[12px] text-ink-2 hover:border-line-3 hover:text-ink" onClick={() => modulePrefs.resetAll()}>
          Reset
        </button>
      </Row>
    </>
  );
}
