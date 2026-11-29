/**
 * What a QR code in the snip says, in words: a web link (Open), a Wi-Fi
 * network (its name; Copy gives the password), or plain text. Pure.
 */

export interface QrInfo {
  kind: "link" | "wifi" | "text";
  /** What the chip shows. */
  label: string;
  /** What Copy puts on the clipboard, and the button's words. */
  copy: string;
  copyLabel: string;
  /** A web link to open (http / https only). */
  link?: string;
}

/** The fields of a "WIFI:T:WPA;S:name;P:pass;;" code (\ escapes ; , : and \). */
export function wifiFields(raw: string): Record<string, string> | null {
  if (!/^WIFI:/i.test(raw)) return null;
  const out: Record<string, string> = {};
  let key = "";
  let val = "";
  let inVal = false;
  const body = raw.slice(5);
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === "\\" && i + 1 < body.length) {
      i++;
      if (inVal) val += body[i];
      else key += body[i];
      continue;
    }
    if (!inVal && c === ":") inVal = true;
    else if (c === ";") {
      if (key) out[key.toUpperCase()] = val;
      key = "";
      val = "";
      inVal = false;
    } else if (inVal) val += c;
    else key += c;
  }
  if (key) out[key.toUpperCase()] = val;
  // Any WIFI: code is read as Wi-Fi (its password never shows as text),
  // even one without a network name.
  return out;
}

export function qrInfo(raw: string): QrInfo {
  const text = raw.trim();
  if (/^https?:\/\/\S+$/i.test(text)) return { kind: "link", label: text, copy: text, copyLabel: "Copy", link: text };
  const w = wifiFields(text);
  if (w) {
    const name = w.S || "(no name)";
    const security = w.T && w.T.toLowerCase() !== "nopass" ? ` (${w.T.toUpperCase()})` : " (open)";
    return w.P
      ? { kind: "wifi", label: `Wi-Fi “${name}”${security}`, copy: w.P, copyLabel: "Copy password" }
      : { kind: "wifi", label: `Wi-Fi “${name}”${security}`, copy: name, copyLabel: "Copy name" };
  }
  return { kind: "text", label: text, copy: raw, copyLabel: "Copy" };
}
