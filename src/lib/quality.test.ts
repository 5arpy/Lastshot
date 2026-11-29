import { describe, expect, it } from "vitest";
import { bitrateText, lengthText, matchQuality, qualityBitrate, qualityLabel, sizePerMinuteText } from "./quality";

describe("quality presets", () => {
  it("gives the bitrates people know at 1080p60", () => {
    expect(qualityBitrate("small", 1920, 1080, 60)).toBe(6000);
    expect(qualityBitrate("balanced", 1920, 1080, 60)).toBe(12000);
    expect(qualityBitrate("max", 1920, 1080, 60)).toBe(25000);
  });

  it("follows the picture's size and, more slowly, the frame rate", () => {
    const b = (w: number, h: number, fps: number) => qualityBitrate("balanced", w, h, fps);
    expect(b(2560, 1440, 60)).toBeGreaterThan(b(1920, 1080, 60) * 1.6);
    expect(b(1280, 720, 60)).toBeLessThan(b(1920, 1080, 60) * 0.5);
    // 30 fps needs more than half of 60 fps; 144 fps less than 2.4 times.
    expect(b(1920, 1080, 30)).toBeGreaterThan(6000);
    expect(b(1920, 1080, 30)).toBeLessThan(9000);
    expect(b(1920, 1080, 144)).toBeLessThan(12000 * 2.4);
    expect(b(1920, 1080, 144)).toBeGreaterThan(12000 * 1.5);
  });

  it("stays inside what the settings take, and works before the size is known", () => {
    expect(qualityBitrate("max", 7680, 4320, 240)).toBe(150000);
    expect(qualityBitrate("small", 320, 200, 5)).toBe(1000);
    expect(qualityBitrate("balanced", 0, 0, 60)).toBe(12000);
  });

  it("recognises a preset's bitrate and calls anything else custom", () => {
    expect(matchQuality(12000, 1920, 1080, 60)).toBe("balanced");
    expect(matchQuality(12500, 1920, 1080, 60)).toBe("balanced");
    expect(matchQuality(18000, 1920, 1080, 60)).toBe("custom");
    expect(qualityLabel(6000, 1920, 1080, 60)).toBe("Small");
    expect(qualityLabel(18000, 1920, 1080, 60)).toBe("Custom (18 Mbit/s)");
  });

  it("says rates, sizes and lengths in plain words", () => {
    expect(bitrateText(12000)).toBe("12 Mbit/s");
    expect(bitrateText(2500)).toBe("2.5 Mbit/s");
    expect(bitrateText(800)).toBe("800 kbit/s");
    expect(sizePerMinuteText(12000)).toBe("about 90 MB a minute");
    expect(sizePerMinuteText(150000)).toBe("about 1.1 GB a minute");
    expect(lengthText(30)).toBe("30 s");
    expect(lengthText(90)).toBe("1.5 min");
    expect(lengthText(300)).toBe("5 min");
    expect(lengthText(3600)).toBe("1 h");
  });
});
