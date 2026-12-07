import { StrictMode, lazy, Suspense } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
const App = lazy(() => import("./App"));
import ErrorBoundary from "./components/ErrorBoundary";
import { currentWindowLabel, lastshot } from "./lib/bridge";
import { setShortcutOverrides } from "./lib/shortcuts";
import { initTheme } from "./lib/theme";
import { installBrowserKeyGuard } from "./lib/browserKeys";
import { installSink } from "./lib/sink";
import { installKeyFocus } from "./lib/keyFocus";
import { installCutTips } from "./lib/cutTips";
import { installRightClickCancel } from "./lib/rightClick";
import { barIdOf, frameIdOf } from "./popout/frames";
import { loadGuard, startGuard } from "./lib/uiGuard";

// The UI watchdog's beat starts first: a page that hangs in its first render is still seen (ui_guard.rs).
startGuard();

// The screenshot overlay runs in its own window ("snip"), kept loaded and
// hidden between opens (SnipHost); `?snip` opens it in a plain browser for
// testing. It is loaded separately so the main window does not carry its code.
const SnipHost = lazy(() => import("./components/SnipHost"));
const ControlBar = lazy(() => import("./components/ControlBar"));
const FrameWindow = lazy(() => import("./popout/FrameWindow"));
const FrameBar = lazy(() => import("./popout/FrameBar"));
const PresentWindow = lazy(() => import("./present/PresentWindow"));
const HistoryPanel = lazy(() => import("./components/HistoryPanel"));
const TextAskHost = lazy(() => import("./components/TextAskHost"));
const DrawBarWindow = lazy(() => import("./present/DrawBarWindow"));
const params = new URLSearchParams(location.search);
const isSnip = currentWindowLabel() === "snip" || params.has("snip");
const isBar = currentWindowLabel() === "bar" || params.has("bar");
// Draw on screen ("present"), `?present` in a browser.
const isPresent = currentWindowLabel() === "present" || params.has("present");
// Draw on screen's toolbar in its own window ("drawbar"), `?drawbar` in a browser.
const isDrawBar = currentWindowLabel() === "drawbar" || params.has("drawbar");
// A pop-out frame (`frame-<id>`), or `?frame=<id>` in a browser.
const frameId = frameIdOf(currentWindowLabel(), location.search);
// A pop-out frame detached control bar (`framebar-<id>`).
const barFrameId = barIdOf(currentWindowLabel(), location.search);

// Dev only, `?stub=1`: the UI driver's stand-in for the backend. `import.meta.env.DEV` is false in a build, so the
// import and the whole src/stub folder drop out of it.
if (import.meta.env.DEV && params.has("stub")) await import("./stub/install");

initTheme();
// Every window: its sound plays where Lastshot's output (and this window's own choice) says.
installSink();
// Every window: no browser keys or menus (reload, print, zoom, devtools…).
installBrowserKeyGuard();
// Every window: who owns a key (a click never keeps the keys; Tab gives a control its own).
installKeyFocus();
installCutTips();
// Every window: a right-click while a menu is open only closes it.
installRightClickCancel();
// Windows with keys (the app's, frames): the user's rebound shortcuts, kept current.
if (lastshot.isTauri() && !isSnip && !isBar && !isPresent && !isDrawBar) {
  void lastshot.getSettings().then((s) => setShortcutOverrides(s.shortcuts)).catch(() => undefined);
  void lastshot.onSettings((s) => setShortcutOverrides(s.shortcuts));
}

// The held tabs are known before any tab mounts (a tab that froze last time never loads on its own).
const mount = () => createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ErrorBoundary>
      {barFrameId ? (
        <Suspense fallback={null}>
          <FrameBar id={barFrameId} />
        </Suspense>
      ) : frameId ? (
        <Suspense fallback={null}>
          <FrameWindow id={frameId} />
        </Suspense>
      ) : isDrawBar ? (
        <Suspense fallback={null}>
          <DrawBarWindow />
        </Suspense>
      ) : isPresent ? (
        <Suspense fallback={null}>
          <PresentWindow />
          <HistoryPanel />
          <TextAskHost />
        </Suspense>
      ) : isBar ? (
        <Suspense fallback={null}>
          <ControlBar />
        </Suspense>
      ) : isSnip ? (
        <Suspense fallback={null}>
          <SnipHost />
        </Suspense>
      ) : (
        // The main window and windows of tabs dragged out of it (`shell-<n>`).
        <Suspense fallback={null}>
          <App />
        </Suspense>
      )}
    </ErrorBoundary>
  </StrictMode>
);
void loadGuard().then(mount, mount);
