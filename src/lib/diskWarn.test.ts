import { describe, expect, it } from "vitest";
import { lowSpace, lowSpaceText } from "./diskWarn";

describe("low disk space at launch", () => {
  it("warns under 5 GB or under 20 minutes at the bitrate", () => {
    const disks = [
      { root: "C:\\", totalBytes: 500e9, freeBytes: 200e9 },
      { root: "D:\\", totalBytes: 500e9, freeBytes: 3.2e9 },
      { root: "E:\\", totalBytes: 500e9, freeBytes: 8e9 },
    ];
    // 20 Mbit/s = 150 MB a minute: E: holds 53 minutes, D: 21.
    expect(lowSpace(disks, 20000).map((d) => d.root)).toEqual(["D:\\"]);
    // 100 Mbit/s = 750 MB a minute: E: holds 10 minutes now.
    expect(lowSpace(disks, 100000).map((d) => d.root)).toEqual(["D:\\", "E:\\"]);
    // The reserve the recorder keeps free counts.
    expect(lowSpace([{ root: "F:\\", totalBytes: 1, freeBytes: 6e9 }], 20000, 4000)[0]?.minutes).toBe(13);
  });
  it("says it plainly", () => {
    expect(lowSpaceText({ root: "D:\\", freeBytes: 3.2e9, minutes: 21 })).toBe("3.2 GB free on drive D, about 21 minutes of video at your quality.");
    expect(lowSpaceText({ root: "D:\\", freeBytes: 40e9, minutes: 300 })).toContain("about 5 hours");
  });
});
