import { describe, expect, it } from "vitest";
import { isDiscordWebhook, maskWebhook, sameWebhook } from "./discordWebhook";

const TOKEN = "AbC_def-123456789xyzQWE";
const GOOD = `https://discord.com/api/webhooks/123456789012345678/${TOKEN}`;

describe("isDiscordWebhook", () => {
  it("accepts the URL Discord copies, and its other hosts and API versions", () => {
    expect(isDiscordWebhook(GOOD)).toBeNull();
    expect(isDiscordWebhook(`  ${GOOD}  `)).toBeNull();
    expect(isDiscordWebhook(`${GOOD}/`)).toBeNull();
    expect(isDiscordWebhook(`https://discordapp.com/api/webhooks/1/${TOKEN}`)).toBeNull();
    expect(isDiscordWebhook(`https://ptb.discord.com/api/webhooks/1/${TOKEN}`)).toBeNull();
    expect(isDiscordWebhook(`https://canary.discord.com/api/webhooks/1/${TOKEN}`)).toBeNull();
    expect(isDiscordWebhook(`https://discord.com/api/v10/webhooks/1/${TOKEN}`)).toBeNull();
    expect(isDiscordWebhook(`${GOOD}?thread_id=55`)).toBeNull();
  });

  it("says why other text is refused", () => {
    expect(isDiscordWebhook("")).toMatch(/Paste/);
    expect(isDiscordWebhook("hello")).toMatch(/not a link/);
    expect(isDiscordWebhook(GOOD.replace("https", "http"))).toMatch(/https/);
    expect(isDiscordWebhook(`https://evil.com/api/webhooks/1/${TOKEN}`)).toMatch(/not a Discord link/);
    expect(isDiscordWebhook(`https://discord.com.evil.com/api/webhooks/1/${TOKEN}`)).toMatch(/not a Discord link/);
    expect(isDiscordWebhook("https://discord.com/channels/1/2")).toMatch(/not a webhook/);
    expect(isDiscordWebhook("https://discord.com/api/webhooks/123")).toMatch(/cut short/);
    expect(isDiscordWebhook(`https://discord.com/api/webhooks/abc/${TOKEN}`)).toMatch(/cut short/);
    expect(isDiscordWebhook(`https://discord.com/api/webhooks/1/${TOKEN}/slack`)).toMatch(/cut short/);
  });
});

describe("maskWebhook", () => {
  it("shows only the last 6 characters of the token", () => {
    expect(maskWebhook(GOOD)).toBe("…xyzQWE");
    expect(maskWebhook(`${GOOD}/`)).toBe("…xyzQWE");
    expect(maskWebhook(GOOD)).not.toContain("AbC");
  });
});

describe("sameWebhook", () => {
  it("matches the same webhook written differently", () => {
    expect(sameWebhook(GOOD, `https://discordapp.com/api/v10/webhooks/123456789012345678/${TOKEN}/`)).toBe(true);
    expect(sameWebhook(GOOD, `https://discord.com/api/webhooks/2/${TOKEN}`)).toBe(false);
  });
});
