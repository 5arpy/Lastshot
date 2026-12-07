import { useEffect, useRef, useState } from "react";
import { lastshot } from "../lib/bridge";
import { isDiscordWebhook, maskWebhook, sameWebhook } from "../lib/discordWebhook";
import { cn } from "../utils/cn";

export type DiscordChannel = { name: string; url: string };

/** At most this many channels (the Rust side keeps the same limit). */
export const MAX_DISCORD_CHANNELS = 20;
const FALLBACK_NAME = "Discord channel";

const errText = (e: unknown): string => {
  const s = e instanceof Error ? e.message : typeof e === "string" ? e : "";
  return s.trim() || "Discord did not answer. Check your connection and try again.";
};

const INPUT = "rounded-md border border-line bg-surface-2 px-2 py-1 text-[12px] text-ink outline-none focus:border-accent";
const BUTTON = "rounded-md border border-line bg-surface-2 px-2 py-1 text-[12px] text-ink-2 transition-colors hover:text-ink disabled:opacity-50 disabled:hover:text-ink-2";

/**
 * Settings › Sharing › Discord channels: the webhooks "Send to Discord" in the Share
 * menu posts to. Paste a webhook URL, it is checked with Discord and added under the
 * webhook's own name; names can be changed, each entry can be checked again or removed.
 */
export function DiscordChannels({ value, onChange }: { value: DiscordChannel[]; onChange: (next: DiscordChannel[]) => void }) {
  const list = value ?? [];
  const full = list.length >= MAX_DISCORD_CHANNELS;
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The URL Discord could not confirm: "Add anyway" adds it as typed. */
  const [unchecked, setUnchecked] = useState<string | null>(null);
  const token = useRef(0);
  useEffect(() => () => void (token.current += 1), []);

  const put = (entry: DiscordChannel) => {
    onChange([...list, entry].slice(0, MAX_DISCORD_CHANNELS));
    setDraft("");
    setError(null);
    setUnchecked(null);
  };

  const add = async (raw: string) => {
    const url = raw.trim();
    if (busy) return;
    setUnchecked(null);
    if (full) return setError(`The list is full (${MAX_DISCORD_CHANNELS} channels). Remove one to add another.`);
    const bad = isDiscordWebhook(url);
    if (bad) return setError(bad);
    if (list.some((c) => sameWebhook(c.url, url))) return setError("Already in the list.");
    setError(null);
    setBusy(true);
    const mine = ++token.current;
    try {
      const info = await lastshot.checkDiscordWebhook(url);
      if (mine !== token.current) return;
      put({ name: info.name?.trim() || FALLBACK_NAME, url });
    } catch (e) {
      if (mine !== token.current) return;
      setError(errText(e));
      setUnchecked(url);
    } finally {
      if (mine === token.current) setBusy(false);
    }
  };

  const edit = (i: number, patch: Partial<DiscordChannel>) => onChange(list.map((c, j) => (j === i ? { ...c, ...patch } : c)));
  const remove = (i: number) => onChange(list.filter((_, j) => j !== i));

  return (
    <div className="flex flex-col gap-2" data-testid="discord-channels">
      <div className="flex items-center gap-2">
        <input
          type="text"
          value={draft}
          disabled={full}
          spellCheck={false}
          autoComplete="off"
          placeholder={full ? `The list is full (${MAX_DISCORD_CHANNELS} channels)` : "Paste a webhook URL (https://discord.com/api/webhooks/…)"}
          aria-label="Discord webhook URL"
          onChange={(e) => {
            setDraft(e.target.value);
            setError(null);
            setUnchecked(null);
            if (busy) {
              token.current += 1;
              setBusy(false);
            }
          }}
          onPaste={(e) => {
            // Pasting a whole webhook link into an empty box adds it at once.
            const text = e.clipboardData.getData("text").trim();
            if (draft.trim() || !text || isDiscordWebhook(text)) return;
            e.preventDefault();
            setDraft(text);
            void add(text);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              void add(draft);
            } else if (e.key === "Escape" && draft) {
              e.preventDefault();
              e.stopPropagation();
              token.current += 1;
              setBusy(false);
              setDraft("");
              setError(null);
              setUnchecked(null);
            }
          }}
          className={cn(INPUT, "min-w-0 flex-1 font-mono")}
        />
        <button type="button" disabled={full || busy || !draft.trim()} onClick={() => void add(draft)} className={BUTTON}>
          {busy ? "Checking…" : "Add"}
        </button>
      </div>
      {busy && <div className="text-[11px] text-ink-3">Checking with Discord…</div>}
      {error && (
        <div className="flex flex-wrap items-center gap-2 text-[11px] text-danger" role="alert">
          <span>{error}</span>
          {unchecked && (
            <button
              type="button"
              onClick={() => put({ name: FALLBACK_NAME, url: unchecked })}
              className="rounded border border-line bg-surface-2 px-1.5 py-0.5 text-[11px] text-ink-2 hover:text-ink"
            >
              Add anyway
            </button>
          )}
        </div>
      )}
      {full && !error && (
        <div className="text-[11px] text-ink-3">{`That's the most: ${MAX_DISCORD_CHANNELS} channels. Remove one to add another.`}</div>
      )}
      {list.length > 0 && (
        <ul className="flex flex-col gap-1">
          {list.map((c, i) => (
            <ChannelItem key={c.url} channel={c} onRename={(name) => edit(i, { name })} onRemove={() => remove(i)} />
          ))}
        </ul>
      )}
    </div>
  );
}

type CheckState = { kind: "checking" } | { kind: "ok"; name: string } | { kind: "bad"; reason: string } | null;

function ChannelItem({ channel, onRename, onRemove }: { channel: DiscordChannel; onRename: (name: string) => void; onRemove: () => void }) {
  const [name, setName] = useState(channel.name);
  const [check, setCheck] = useState<CheckState>(null);
  const token = useRef(0);
  useEffect(() => setName(channel.name), [channel.name]);
  useEffect(() => () => void (token.current += 1), []);

  const commit = () => {
    const next = name.trim();
    if (!next) return setName(channel.name);
    if (next !== channel.name) onRename(next);
    if (next !== name) setName(next);
  };

  const runCheck = async () => {
    const mine = ++token.current;
    setCheck({ kind: "checking" });
    try {
      const info = await lastshot.checkDiscordWebhook(channel.url);
      if (mine === token.current) setCheck({ kind: "ok", name: info.name });
    } catch (e) {
      if (mine === token.current) setCheck({ kind: "bad", reason: errText(e) });
    }
  };

  return (
    <li className="flex flex-col gap-0.5 rounded-md border border-line bg-surface-2 px-2 py-1">
      <div className="flex items-center gap-2">
        <input
          type="text"
          value={name}
          maxLength={80}
          aria-label={`Name of the Discord channel ${channel.name}`}
          title="The name shown in the Share menu. Enter keeps it, Esc puts it back."
          onChange={(e) => setName(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              commit();
              e.currentTarget.blur();
            } else if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              setName(channel.name);
              // Blur after the revert has rendered, so commit sees the old name.
              const el = e.currentTarget;
              requestAnimationFrame(() => el.blur());
            }
          }}
          className="min-w-0 flex-1 rounded border border-transparent bg-transparent px-1 py-0.5 text-[12px] text-ink outline-none hover:border-line focus:border-accent focus:bg-app"
        />
        <span className="shrink-0 font-mono text-[11px] text-ink-3" title="The end of the webhook link (the rest stays hidden: it works like a password)">
          {maskWebhook(channel.url)}
        </span>
        <button
          type="button"
          onClick={() => void runCheck()}
          disabled={check?.kind === "checking"}
          className="shrink-0 rounded border border-line bg-surface-2 px-1.5 py-0.5 text-[11px] text-ink-2 hover:text-ink disabled:opacity-50"
        >
          Check
        </button>
        <button
          type="button"
          onClick={onRemove}
          aria-label={`Remove ${channel.name}`}
          title="Remove from the list (the webhook stays in Discord)"
          className="shrink-0 rounded px-1.5 py-0.5 text-[13px] leading-none text-ink-3 hover:text-danger"
        >
          ×
        </button>
      </div>
      {check && (
        <div
          className={cn("px-1 text-[11px]", check.kind === "bad" ? "text-danger" : check.kind === "ok" ? "text-ink-2" : "text-ink-3")}
          role={check.kind === "bad" ? "alert" : undefined}
        >
          {check.kind === "checking" ? "Checking…" : check.kind === "ok" ? `OK: it works (Discord calls it “${check.name}”).` : check.reason}
        </div>
      )}
    </li>
  );
}
