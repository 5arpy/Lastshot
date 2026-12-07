import { useEffect, useRef, useState } from "react";
import { Choice, Row, Toggle } from "./ui";
import { PRERENDER_MB, PRERENDER_MODES, onPrefsChange, readPrefs, useViewerPrefs, type ViewerPrefs } from "../viewer/prefs";
import { previewShotName } from "../viewer/shotName";
import { readResumeMode, writeResumeMode, type ResumeMode } from "../viewer/resume";
import { moduleRow, parseModulePrefs, putModuleRow, useModulePrefs } from "../fileview/prefs";
import { recordStore, wordsOf } from "../lib/history/ops";

const mbWord = (mb: number) => (mb >= 1024 ? `${mb / 1024} GB` : `${mb} MB`);

/**
 * Settings → App: how the viewer (video, audio, pictures) behaves. The viewer's own menus change the same values.
 * Every change is one step of the Settings history, named in the row's words (card T14, T15), replayed through its store (T18).
 */
export default function ViewerRows() {
  const [prefs, setPrefs] = useViewerPrefs();
  const mp = useModulePrefs();
  const [resume, setResume] = useState<ResumeMode>(readResumeMode);
  // The name field keeps what is typed (an empty field is allowed while typing; the saved value then falls back to the default).
  const [shot, setShot] = useState(prefs.shotName);
  const shotBox = useRef<HTMLInputElement>(null);
  const shotFrom = useRef<string | null>(null);
  useEffect(() => onPrefsChange(() => setResume(readResumeMode())), []);
  // An undo or a change elsewhere shows in the field, but never while it is typed in.
  useEffect(() => {
    if (document.activeElement !== shotBox.current) setShot(prefs.shotName);
  }, [prefs.shotName]);
  const vput = (label: string, patch: Partial<ViewerPrefs>, words?: Record<string, string>) =>
    recordStore("viewer", label, prefs as unknown as Record<string, unknown>, patch, (p) => setPrefs(p as Partial<ViewerPrefs>), words);
  const mput = (label: string, patch: Record<string, unknown>, words?: Record<string, string>) => recordStore("module", label, moduleRow(mp), patch, putModuleRow, words);
  const shotDone = () => {
    const from = shotFrom.current;
    shotFrom.current = null;
    if (from !== null) recordStore("viewer", "Viewer: saved frames are named", { shotName: from }, { shotName: readPrefs().shotName }, () => {});
  };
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
          onPick={(v) =>
            recordStore("resume", "Viewer: pick up where you left off", { mode: resume }, { mode: v }, (p) => (setResume(p.mode as ResumeMode), writeResumeMode(p.mode as ResumeMode)), { ask: "Ask", always: "Always", never: "Never" })
          }
        />
      </Row>
      <Row label="Viewer: when I leave its tab" hint="A video or song keeps playing when you switch to another tab or window (media keys still control it). Pause: it stops until you come back. Moving pictures (GIF, WebP) always pause while hidden.">
        <Choice
          options={[
            { value: "play", label: "Keep playing" },
            { value: "pause", label: "Pause" },
          ]}
          value={prefs.leaveTab}
          onPick={(v) => vput("Viewer: when I leave its tab", { leaveTab: v as "play" | "pause" }, { "play": "Keep playing", "pause": "Pause" })}
        />
      </Row>
      <Row label="Viewer: ask before opening files in other apps" hint="The viewer's list asks before it opens a file it cannot show (a PDF, a text file) in its own app. Programs and scripts always ask, whatever this says.">
        <Toggle on={prefs.askOther} onClick={() => vput("Viewer: ask before opening files in other apps", { askOther: !prefs.askOther })} label="Ask before opening files in other apps" />
      </Row>
      <Row label="Viewer: play when a file opens" hint="Off: files open paused on their first frame.">
        <Toggle on={prefs.autoplay} onClick={() => vput("Viewer: play when a file opens", { autoplay: !prefs.autoplay })} label="Play when a file opens" />
      </Row>
      <Row label="Viewer: animated pictures play when they open" hint="GIF, WebP and APNG files that move start playing by themselves. Off: they open paused on their first frame (Space plays).">
        <Toggle on={prefs.animAutoplay} onClick={() => vput("Viewer: animated pictures play when they open", { animAutoplay: !prefs.animAutoplay })} label="Animated pictures play when they open" />
      </Row>
      <Row label="Viewer: videos play as sound only" hint="A video plays without its picture: the sound's wave (or a visualizer) shows instead. Good for lectures and music videos. Alt+V switches it in the viewer.">
        <Toggle on={prefs.audioOnly} onClick={() => vput("Viewer: videos play as sound only", { audioOnly: !prefs.audioOnly })} label="Videos play as sound only" />
      </Row>
      <Row label="Viewer: visualizer for sound" hint="What a song or an audio-only video shows while it plays. Alt+W goes round the styles in the viewer.">
        <Choice
          options={[
            { value: "off", label: "No animation" },
            { value: "bars", label: "Bars" },
            { value: "wave", label: "Waveform line" },
            { value: "circle", label: "Circle" },
          ]}
          value={prefs.visualizer}
          onPick={(v) => vput("Viewer: visualizer for sound", { visualizer: v === "bars" || v === "wave" || v === "circle" ? v : "off" }, { "off": "No animation", "bars": "Bars", "wave": "Waveform line", "circle": "Circle" })}
        />
      </Row>
      <Row label="Viewer: fade sound in and out" hint="Sound fades in at the start (and after a pause) and out at the end of a track. Off by default; it needs no setup beyond this.">
        <Choice
          options={[
            { value: "0", label: "Off" },
            { value: "500", label: "0.5 s" },
            { value: "1000", label: "1 s" },
            { value: "2000", label: "2 s" },
            { value: "4000", label: "4 s" },
          ]}
          value={String(prefs.fadeMs)}
          onPick={(v) => vput("Viewer: fade sound in and out", { fadeMs: Number(v) }, { "0": "Off", "500": "0.5 s", "1000": "1 s", "2000": "2 s", "4000": "4 s" })}
        />
      </Row>
      <Row label="Viewer: crossfade between songs" hint="The next song starts this long before the end of this one, fading in while this one fades out. Songs in a list only; a gap-free hand-over is not done yet.">
        <Choice
          options={[
            { value: "0", label: "Off" },
            { value: "2000", label: "2 s" },
            { value: "4000", label: "4 s" },
            { value: "6000", label: "6 s" },
            { value: "10000", label: "10 s" },
          ]}
          value={String(prefs.crossfadeMs)}
          onPick={(v) => vput("Viewer: crossfade between songs", { crossfadeMs: Number(v) }, { "0": "Off", "2000": "2 s", "4000": "4 s", "6000": "6 s", "10000": "10 s" })}
        />
      </Row>
      <Row label="Viewer: even out volume between songs (ReplayGain tags)" hint="Uses the ReplayGain tags in the file (mp3, flac, ogg, opus, m4a): loud and quiet songs play at one level. Track: each song on its own. Album: keeps an album's own balance. A file without tags plays as it is.">
        <Choice
          options={[
            { value: "off", label: "Off" },
            { value: "track", label: "Track" },
            { value: "album", label: "Album" },
          ]}
          value={prefs.replayGain}
          onPick={(v) => vput("Viewer: even out volume between songs (ReplayGain tags)", { replayGain: v === "track" || v === "album" ? v : "off" }, { "off": "Off", "track": "Track", "album": "Album" })}
        />
      </Row>
      <Row label="Viewer: saved frames are named" hint="Tokens: {name} the file's name, {f} f123 (the frame), {frame}, {time} 00-01-23, {ms} with milliseconds, {date}, {clock}, {stamp} date and time, {w} {h}, {n} a running number. A name that exists gets a number added. Example below.">
        <div className="flex flex-col items-end gap-1">
          <input
            type="text"
            value={shot}
            onFocus={() => (shotFrom.current = readPrefs().shotName)}
            onChange={(e) => {
              setShot(e.target.value);
              setPrefs({ shotName: e.target.value });
            }}
            onBlur={shotDone}
            onKeyDown={(e) => {
              if (e.key === "Enter") (shotDone(), (shotFrom.current = readPrefs().shotName));
            }}
            spellCheck={false}
            className="w-64 rounded border border-line bg-app px-2 py-1 font-mono text-[12px] text-ink outline-none focus:border-accent"
            aria-label="Name for saved frames"
            data-testid="settings-shot-name"
          />
          <span className="max-w-64 truncate font-mono text-[11px] text-ink-4" data-testid="settings-shot-preview">{previewShotName(shot)}</span>
        </div>
      </Row>
      <Row label="Viewer: keep the pitch at other speeds" hint="On: faster or slower playback keeps voices natural. Off: the pitch follows the speed.">
        <Toggle on={prefs.keepPitch} onClick={() => vput("Viewer: keep the pitch at other speeds", { keepPitch: !prefs.keepPitch })} label="Keep the pitch when the speed changes" />
      </Row>
      <Row label="Viewer: keep the screen awake" hint="Stops the display from sleeping or the screen saver from starting during a video. Sound files don't need it.">
        <Toggle on={prefs.keepAwake} onClick={() => vput("Viewer: keep the screen awake", { keepAwake: !prefs.keepAwake })} label="Keep the screen awake while a video plays" />
      </Row>
      <Row label="Viewer: after Delete" hint="What the viewer shows once the file it showed is deleted (to the Recycle Bin, or for good after you said yes). With the last file gone it closes either way (opened from Files in the same tab: back to Files).">
        <Choice
          options={[
            { value: "next", label: "The next file" },
            { value: "close", label: "Close the viewer" },
          ]}
          value={prefs.afterDelete}
          onPick={(v) => vput("Viewer: after Delete", { afterDelete: v === "close" ? "close" : "next" }, { "next": "The next file", "close": "Close the viewer" })}
        />
      </Row>
      <Row label="Viewer: show the time left" hint="The time label counts down (-1:23) instead of showing the total length. Click the label in the viewer to switch quickly.">
        <Toggle on={prefs.remaining} onClick={() => vput("Viewer: show the time left", { remaining: !prefs.remaining })} label="Show the time left" />
      </Row>
      <Row label="Viewer: bars float over the picture" hint="Full screen and clean view always float the bars. On: a window does too, so the picture keeps the whole window. Hide everything (see Shortcuts) hides bars, pointer and panel for a clean picture; Esc brings them back.">
        <Toggle on={prefs.floatBars} onClick={() => vput("Viewer: bars float over the picture", { floatBars: !prefs.floatBars })} label="Bars float over the picture" />
      </Row>
      <Row label="Viewer: hide the bars after" hint="Floating bars hide after the mouse rests this long. Never: they stay until you hide them (clean view or hide everything).">
        <Choice
          options={[
            { value: "1", label: "1 s" },
            { value: "2", label: "2 s" },
            { value: "3", label: "3 s" },
            { value: "5", label: "5 s" },
            { value: "10", label: "10 s" },
            { value: "0", label: "Never" },
          ]}
          value={String(prefs.barsDelay)}
          onPick={(v) => vput("Viewer: hide the bars after", { barsDelay: Number(v) }, { "1": "1 s", "2": "2 s", "3": "3 s", "5": "5 s", "10": "10 s", "0": "Never" })}
        />
      </Row>
      <Row label="Viewer: keep the bars while paused" hint="Off: a paused picture hides its bars too, so a screenshot or a close look has nothing over it.">
        <Toggle on={prefs.barsKeepPaused} onClick={() => vput("Viewer: keep the bars while paused", { barsKeepPaused: !prefs.barsKeepPaused })} label="Keep the bars while paused" />
      </Row>
      <Row label="Viewer: the bars come back" hint="On a mouse move (the default), or only when the pointer touches the top or bottom edge, so a move never pops them over the picture.">
        <Choice
          options={[
            { value: "move", label: "On a mouse move" },
            { value: "edge", label: "At the edge only" },
          ]}
          value={prefs.barsEdgeOnly ? "edge" : "move"}
          onPick={(v) => vput("Viewer: the bars come back", { barsEdgeOnly: v === "edge" }, { "move": "On a mouse move", "edge": "At the edge only" })}
        />
      </Row>
      <Row label="Viewer: touching an edge shows its bar" hint="Works even when the bars are hidden. Off: only a mouse move (or the keyboard) shows them.">
        <Toggle on={prefs.barsEdge} onClick={() => vput("Viewer: touching an edge shows its bar", { barsEdge: !prefs.barsEdge })} label="Edge shows the bar" />
      </Row>
      <Row label="Viewer: hide the pointer with the bars" hint="The mouse pointer disappears when the bars do, and comes back when the mouse moves.">
        <Toggle on={prefs.hideCursor} onClick={() => vput("Viewer: hide the pointer with the bars", { hideCursor: !prefs.hideCursor })} label="Hide the pointer with the bars" />
      </Row>
      <Row label="Viewer: sound wave on the seek bar" hint="The bar shows the clip's sound, so shots and voices are easy to find (Ctrl+Shift+Right jumps to the next loud moment). Songs always show it.">
        <Toggle on={prefs.wave} onClick={() => vput("Viewer: sound wave on the seek bar", { wave: !prefs.wave })} label="The sound wave on the seek bar" />
      </Row>
      <Row label="Viewer: faint peak outline on the wave" hint="Behind the solid wave (the loudness) a very faint outline shows the loudest peaks where they stick out. Off keeps only the solid wave. Also used in the editor.">
        <Toggle on={prefs.waveOutline} onClick={() => vput("Viewer: faint peak outline on the wave", { waveOutline: !prefs.waveOutline })} label="The faint peak outline on the wave" />
      </Row>
      <Row label="Viewer: sound wave on long videos" hint="A video over 3 hours or 4 GB: its wave reads the whole file (a normal episode reads in a few seconds, in the background, and fills in from the start). Only while paused (the default for these) keeps playback smooth on slow drives; it stops on Play and is read again at the next pause.">
        <Choice
          options={[
            { value: "paused", label: "Only while paused" },
            { value: "always", label: "Always" },
            { value: "off", label: "Never" },
          ]}
          value={prefs.waveBig}
          onPick={(v) => vput("Viewer: sound wave on long videos", { waveBig: v === "always" ? "always" : v === "off" ? "off" : "paused" }, { "paused": "Only while paused", "always": "Always", "off": "Never" })}
        />
      </Row>
      <Row label="Viewer: pre-render by itself" hint="Pre-render decodes the video ahead into memory so frame-by-frame steps and scrubbing are instant. When I step or scrub (the default): a few seconds around the playhead once you step a frame or scrub. Whenever paused: also around every pause. Never before the picture shows or while playing. U or the Pre-render button does it by hand.">
        <Choice options={PRERENDER_MODES.map((m) => ({ value: m.value, label: m.label }))} value={prefs.prerender} onPick={(v) => vput("Viewer: pre-render by itself", { prerender: v === "off" ? "off" : v === "paused" ? "paused" : "step" }, wordsOf(PRERENDER_MODES))} />
      </Row>
      <Row label="Viewer: pre-render memory" hint="The most memory pre-render uses: a fixed size, lowered only when the PC is short (never more than 70 % of what is free, nor a quarter of all memory). More memory holds a longer part.">
        <Choice
          options={(PRERENDER_MB.includes(prefs.prerenderMB) ? PRERENDER_MB : [...PRERENDER_MB, prefs.prerenderMB].sort((a, b) => a - b)).map((mb) => ({ value: String(mb), label: mbWord(mb) }))}
          value={String(prefs.prerenderMB)}
          onPick={(v) => vput("Viewer: pre-render memory", { prerenderMB: Number(v) }, Object.fromEntries([...PRERENDER_MB, prefs.prerenderMB, Number(v)].map((mb) => [String(mb), mbWord(mb)])))}
        />
      </Row>
      <Row label="Viewer: pre-render around the playhead" hint="How many seconds each side of the playhead pre-render makes by itself (more of it ahead, in the direction you step).">
        <Choice
          options={[
            { value: "2", label: "2 s" },
            { value: "5", label: "5 s" },
            { value: "10", label: "10 s" },
            { value: "20", label: "20 s" },
          ]}
          value={String(prefs.prerenderSpan)}
          onPick={(v) => vput("Viewer: pre-render around the playhead", { prerenderSpan: Number(v) }, { "2": "2 s", "5": "5 s", "10": "10 s", "20": "20 s" })}
        />
      </Row>
      <Row label="Viewer: get the next file ready" hint="A few seconds after a video shows, the start of the next one in the list is read so it opens at once. Off: nothing is read ahead.">
        <Toggle on={prefs.preloadNext} onClick={() => vput("Viewer: get the next file ready", { preloadNext: !prefs.preloadNext })} label="Get the next file ready" />
      </Row>
      <Row label="Viewer: always start in Hand mode" hint="Hand mode (key H, the hand button in the view tools): the plain wheel zooms at the pointer and a plain drag moves the picture, no Ctrl or Alt. Off: the wheel and drag do what they do now; H turns it on for the session.">
        <Toggle on={prefs.handAlways} onClick={() => vput("Viewer: always start in Hand mode", { handAlways: !prefs.handAlways })} label="Always start in Hand mode" />
      </Row>
      <Row label="Viewer: the wheel steps frames when paused" hint="On: with the clip paused and not zoomed in, the wheel and a sideways drag on the picture go frame by frame; Ctrl+wheel zooms. Off: the wheel zooms, as on a picture (Ctrl+wheel steps frames).">
        <Toggle on={prefs.pausedWheel === "frames"} onClick={() => vput("Viewer: the wheel steps frames when paused", { pausedWheel: prefs.pausedWheel === "frames" ? "zoom" : "frames" }, { frames: "On", zoom: "Off" })} label="The wheel on a paused clip steps frames" />
      </Row>
      <Row label="Viewer: wheel up goes forward" hint="On (the default): wheel up goes forward, wheel down back: a frame on the paused picture, 5 s on the seek bar and the wave (Shift 1 s, Ctrl a frame), the animation bar. Off: wheel down goes forward.">
        <Toggle on={prefs.wheelUpForward} onClick={() => vput("Viewer: wheel up goes forward", { wheelUpForward: !prefs.wheelUpForward })} label="Wheel up goes forward" />
      </Row>
      <Row label="Clips: open files in the same tab" hint="Double-click or Enter in Clips shows the file right there; Esc or Back returns to the folder where you were. Off: files open in the viewer tab. Middle-click always opens a new tab.">
        <Toggle on={mp.openInPlace} onClick={() => mput("Clips: open files in the same tab", { openInPlace: !mp.openInPlace })} label="Open files in the same tab" />
      </Row>
      <Row label="Tabs: opening what a tab already shows" hint="Ctrl+click or middle-click on a file, folder or page that is already open in a tab. Open another tab on it (the default, like a browser), or go to the tab that has it. Editor, Studio and Audio exist once either way (then it goes to that tab).">
        <Choice
          options={[
            { value: "another", label: "Open another tab" },
            { value: "goto", label: "Go to that tab" },
          ]}
          value={mp.openAgain}
          onPick={(v) => mput("Tabs: opening what a tab already shows", { openAgain: v === "goto" ? "goto" : "another" }, { "another": "Open another tab", "goto": "Go to that tab" })}
        />
      </Row>
      <Row label="Open files from Lastshot in" hint="Double-click or Enter in Clips, a note's card, a notification: Lastshot shows what it can itself (Markdown in Notes, text and code, PDFs, videos, songs and pictures) and opens the rest in the Windows app. Or choose Windows apps for all of those. Clips, projects and folders always open in Lastshot, and every file's menu has Open with Windows app.">
        <Choice
          options={[
            { value: "viewer", label: "Lastshot when it can" },
            { value: "app", label: "Windows apps" },
          ]}
          value={mp.openOthers}
          onPick={(v) => mput("Open files from Lastshot in", { openOthers: v === "app" ? "app" : "viewer" }, { "viewer": "Lastshot when it can", "app": "Windows apps" })}
        />
      </Row>
      <Row label="Viewer: side panel" hint="The folder of the file on show (as in Clips) and the playlist, beside the picture. P shows or hides it; drag its edge to size it.">
        <Choice
          options={[
            { value: "right", label: "On the right" },
            { value: "left", label: "On the left" },
            { value: "off", label: "Hidden" },
          ]}
          value={mp.side.open ? mp.side.dock : "off"}
          onPick={(v) => mput("Viewer: side panel", { side: v }, { right: "On the right", left: "On the left", off: "Hidden" })}
        />
      </Row>
      <Row label="Viewer: the folder follows the file" hint="When the next file is in another folder, the side panel's Folder tab goes there too (unless you browsed somewhere else in it).">
        <Toggle on={mp.side.follow} onClick={() => mput("Viewer: the folder follows the file", { follow: !mp.side.follow })} label="The folder follows the file" />
      </Row>
      <Row label="Lists: pictures on rows" hint="A small picture on each row of Clips' details, the side panel's folder and the playlist. Ctrl + mouse wheel over a list changes its size.">
        <Toggle
          on={mp.lists.files.thumbs === "always" || mp.lists.browse.thumbs === "always" || mp.lists.queue.thumbs === "always"}
          onClick={() => mput("Lists: pictures on rows", { pictures: !moduleRow(mp).pictures })}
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
          onPick={(v) => mput("Lists: long names", { names: v === "end" ? "end" : v === "start" ? "start" : "middle" }, { middle: "Cut the middle", end: "Cut the end", start: "Cut the start" })}
        />
      </Row>
      <Row label="Lists: reset columns and view" hint="Columns, widths, row pictures and the side panel back to how they came.">
        <button type="button" className="rounded-md border border-line px-2.5 py-1 text-[12px] text-ink-2 hover:border-line-3 hover:text-ink" onClick={() => mput("Lists: reset columns and view", { all: parseModulePrefs(null) })}>
          Reset
        </button>
      </Row>
    </>
  );
}
