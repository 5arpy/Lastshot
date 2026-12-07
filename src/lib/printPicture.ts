/**
 * Prints a picture (a PNG data URL) with the system print dialog: the picture
 * alone on the page, fitted, centred, 10 mm margins. One function for the
 * picture editor and the snip, so both print the same way.
 */
import { whileBlocking } from "./uiGuard";
export function printPicture(url: string): void {
  const f = document.createElement("iframe");
  f.setAttribute("aria-hidden", "true");
  f.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden";
  document.body.appendChild(f);
  const d = f.contentDocument;
  if (!d) return f.remove();
  d.open();
  d.write(
    "<!doctype html><html><head><style>@page{margin:10mm}html,body{margin:0;height:100%}img{display:block;max-width:100%;max-height:100vh;margin:auto;object-fit:contain}</style></head><body><img></body></html>",
  );
  d.close();
  const im = d.querySelector("img")!;
  im.onload = () => {
    f.contentWindow?.focus();
    void whileBlocking(() => f.contentWindow?.print());
    window.setTimeout(() => f.remove(), 60_000);
  };
  im.src = url;
}
