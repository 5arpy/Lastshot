import { describe, expect, it } from "vitest";
import { qrInfo, wifiFields } from "./snipQr";

describe("a QR code in the snip, in words", () => {
  it("opens web links and copies them", () => {
    expect(qrInfo("https://example.com/a?b=1")).toMatchObject({ kind: "link", link: "https://example.com/a?b=1", copyLabel: "Copy" });
  });
  it("names a Wi-Fi network and copies its password", () => {
    const q = qrInfo("WIFI:T:WPA;S:Home Net;P:pa\\;ss;H:false;;");
    expect(q).toMatchObject({ kind: "wifi", label: "Wi-Fi “Home Net” (WPA)", copy: "pa;ss", copyLabel: "Copy password" });
  });
  it("an open network copies its name", () => {
    expect(qrInfo("WIFI:S:Cafe;T:nopass;;")).toMatchObject({ label: "Wi-Fi “Cafe” (open)", copy: "Cafe", copyLabel: "Copy name" });
  });
  it("reads escapes and fields in any order", () => {
    expect(wifiFields("WIFI:P:x\\:y;S:a\\\\b;;")).toEqual({ P: "x:y", S: "a\\b" });
    expect(wifiFields("not wifi")).toBeNull();
  });
  it("anything else is text (no link to open)", () => {
    const q = qrInfo("javascript:alert(1)");
    expect(q.kind).toBe("text");
    expect(q.link).toBeUndefined();
  });
  it("a Wi-Fi code without a name never shows its password", () => {
    const q = qrInfo("WIFI:T:WPA;P:secret;;");
    expect(q.kind).toBe("wifi");
    expect(q.label).not.toContain("secret");
    expect(q.copyLabel).toBe("Copy password");
  });
});
