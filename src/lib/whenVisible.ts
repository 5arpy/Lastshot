/**
 * Runs `fn` now if the window is on screen, else as soon as it is shown.
 * Clips saved mid-match arrive while Lastshot is hidden; their pictures are
 * decoded when someone looks, never during the game. Returns a cancel.
 */
export function whenVisible(fn: () => void): () => void {
  if (typeof document === "undefined" || document.visibilityState === "visible") {
    fn();
    return () => undefined;
  }
  let done = false;
  const on = () => {
    if (done || document.visibilityState !== "visible") return;
    done = true;
    document.removeEventListener("visibilitychange", on);
    fn();
  };
  document.addEventListener("visibilitychange", on);
  return () => {
    done = true;
    document.removeEventListener("visibilitychange", on);
  };
}
