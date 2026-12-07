/**
 * Discord webhook URLs: the check the Settings list and the Share menu use before
 * anything goes to the network. Same rules as `validate_webhook` in
 * src-tauri/src/discord_send.rs:
 *   https only; host discord.com, discordapp.com, ptb.discord.com or canary.discord.com;
 *   path /api/webhooks/<digits>/<token> or /api/v<N>/webhooks/<digits>/<token>.
 */

const HOSTS = new Set(["discord.com", "discordapp.com", "ptb.discord.com", "canary.discord.com"]);
const PATH = /^\/api(?:\/v\d+)?\/webhooks\/(\d+)\/([A-Za-z0-9_-]+)\/?$/;
const WEBHOOK_PATH = /^\/api(?:\/v\d+)?\/webhooks(?:\/|$)/;

export const WEBHOOK_HOWTO =
  "In Discord: Server Settings › Integrations › Webhooks › New Webhook › Copy Webhook URL.";

function parse(url: string): URL | null {
  try {
    return new URL(url.trim());
  } catch {
    return null;
  }
}

/** null when `url` is a Discord webhook link; otherwise the reason, in plain words. */
export function isDiscordWebhook(url: string): string | null {
  const text = (url ?? "").trim();
  if (!text) return "Paste a webhook URL from Discord.";
  if (/\s/.test(text)) return "The link has spaces in it: copy it again from Discord.";
  const u = parse(text);
  if (!u || !/^https?:$/i.test(u.protocol)) return `That is not a link. ${WEBHOOK_HOWTO}`;
  if (u.protocol !== "https:") return "The link must start with https://.";
  const host = u.hostname.toLowerCase();
  if (!HOSTS.has(host)) return "That is not a Discord link: a webhook URL starts with https://discord.com/api/webhooks/.";
  if (!WEBHOOK_PATH.test(u.pathname)) return `That Discord link is not a webhook. ${WEBHOOK_HOWTO}`;
  if (!PATH.test(u.pathname)) return "The webhook link is cut short or changed: copy it again from Discord.";
  return null;
}

/** "…" + the last 6 characters of the webhook's token, so the secret never shows in full. */
export function maskWebhook(url: string): string {
  const u = parse(url ?? "");
  const m = u ? PATH.exec(u.pathname) : null;
  const tail = m ? m[2] : (url ?? "").trim().replace(/\/+$/, "");
  return "…" + tail.slice(-6);
}

/** True when two webhook links point at the same webhook (case of host, trailing slash, api version ignored). */
export function sameWebhook(a: string, b: string): boolean {
  const key = (s: string) => {
    const u = parse(s);
    const m = u ? PATH.exec(u.pathname) : null;
    return m ? `${m[1]}/${m[2]}` : s.trim();
  };
  return key(a) === key(b);
}
