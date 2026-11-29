import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { copyDetailsText, errSentence, errText, explainError, looksRaw, placeOf, redact, SENTENCE, sentenceAt } from "./errors";

describe("one error model", () => {
  it("says the same sentence for the same failure, whoever sent it", () => {
    // Rust's io::Error text, Rust's tagged sentence, an HRESULT and the browser's words.
    const full = [
      "There is not enough space on the disk. (os error 112)",
      "The drive is full. Free up space, or save to another drive.\n[disk-full] There is not enough space on the disk. (os error 112)",
      "Error: Writing failed (0x80070070)",
    ].map((e) => explainError(e));
    for (const ex of full) {
      expect(ex.kind).toBe("disk-full");
      expect(ex.text).toBe(SENTENCE["disk-full"]);
      expect(ex.fixes[0]).toBe("free-space");
    }
    expect(explainError("The process cannot access the file because it is being used by another process. (os error 32)").kind).toBe("in-use");
    expect(explainError("Access is denied. (os error 5)").kind).toBe("access-denied");
    expect(explainError("The network path was not found. (os error 53)").kind).toBe("share-offline");
    expect(explainError("The device is not ready. (os error 21)").kind).toBe("drive-gone");
    expect(explainError("DXGI_ERROR_DEVICE_REMOVED (0x887A0005)").kind).toBe("gpu");
    expect(explainError("The operation timed out").kind).toBe("timed-out");
    expect(explainError({ name: "NotReadableError", message: "Could not start video source" }, { context: "camera" }).text).toMatch(/Another app is using the camera/);
  });

  it("keeps Windows' text and codes for Copy details, never as the headline", () => {
    const ex = explainError("The system cannot find the path specified. (os error 3)", { path: "C:\\Clips\\Ace.mp4" });
    expect(ex.text).toBe("“Ace.mp4” is not there (moved, renamed or deleted).");
    expect(ex.details).toMatch(/os error 3/);
    expect(ex.text).not.toMatch(/os error/);
    // Our own sentence with a code: the code moves to the details.
    const own = explainError("Could not move to the Recycle Bin (code 0x4c7)");
    expect(own.text).toBe("Could not move to the Recycle Bin.");
    expect(own.details).toMatch(/0x4c7/);
  });

  it("names the drive or share it is about", () => {
    expect(placeOf("e:\\Clips\\a.mp4")).toBe("E:");
    expect(placeOf("\\\\nas\\clips\\a.mp4")).toBe("\\\\nas\\clips");
    expect(sentenceAt("drive-gone", "E:\\Clips")).toBe("Drive E: is not connected. Plug it back in, then try again.");
    expect(sentenceAt("share-offline", "\\\\nas\\clips\\x")).toMatch(/^The network folder \\\\nas\\clips is not reachable/);
  });

  it("a plain sentence passes through, a cancel is information", () => {
    expect(errSentence("That name is taken")).toBe("That name is taken.");
    expect(explainError("Cancelled").info).toBe(true);
    expect(explainError(new Error("Moving to the Recycle Bin was cancelled.\n[cancelled]")).info).toBe(true);
    expect(errText(new Error("Error: nope"))).toBe("nope");
    expect(errText({ message: "x" })).toBe("x");
    expect(explainError("").text).toBe(SENTENCE.other);
    expect(looksRaw("That name is taken.")).toBe(false);
    expect(looksRaw("Access is denied. (os error 5)")).toBe(true);
    expect(looksRaw("Access is denied. (os error 5)")).toBe(true);
  });

  it("offers Pick another drive only when saving", () => {
    expect(explainError("There is not enough space on the disk. (os error 112)").fixes).not.toContain("other-drive");
    expect(explainError("There is not enough space on the disk. (os error 112)", { context: "save" }).fixes).toContain("other-drive");
    expect(explainError("Access is denied", { context: "camera" }).fixes[0]).toBe("camera-privacy");
  });

  it("Copy details hides the user's own profile folder", () => {
    expect(redact("C:\\Users\\someone\\Videos\\a.mp4 and d:/users/x/y")).toBe("%USERPROFILE%\\Videos\\a.mp4 and %USERPROFILE%/y");
    const t = copyDetailsText("Could not open", "It is gone.", "os error 2 at C:\\Users\\me\\Clips", "2.0.0");
    expect(t).toBe("Could not open\nIt is gone.\nDetails: os error 2 at %USERPROFILE%\\Clips\nLastshot 2.0.0");
    // A name with a space is hidden whole, and a network PC's name too.
    expect(redact("C:\\Users\\John Smith\\Videos\\a.mp4")).toBe("%USERPROFILE%\\Videos\\a.mp4");
    expect(redact("“C:\\Users\\John Smith” is not there")).toBe("“%USERPROFILE%” is not there");
    expect(redact("at \\\\DESKTOP-ME\\clips\\a.mp4")).toBe("at \\\\<pc>\\clips\\a.mp4");
    expect(redact("\\\\?\\C:\\Users\\me\\a.mp4")).toBe("\\\\?\\%USERPROFILE%\\a.mp4");
  });

  it("reads only what it knows; code talk never becomes the headline", () => {
    // "not found" alone is not a missing file; "Cancelling failed" is not a cancel.
    expect(explainError("Voicemeeter not found").kind).toBe("other");
    expect(explainError("Plugin not found").text).toBe("Plugin not found.");
    expect(explainError("File not found: D:\\a.mp4").kind).toBe("missing");
    expect(explainError("Cancelling the export failed").info).toBe(false);
    // "failed to fetch" or "IPC" in other text is not the engine.
    expect(explainError("Upload failed to fetch the page").kind).toBe("other");
    expect(explainError("command save_replay not found").kind).toBe("no-contact");
    // 0x8007xxxx wraps a Win32 code, as in Rust.
    expect(explainError("Write failed (0x80070020)").kind).toBe("in-use");
    expect(explainError("Open failed (0x80070015)").kind).toBe("drive-gone");
    // Raw text that matches no kind: the plain sentence, the text in the details.
    const raw = explainError("GlobalLock returned null");
    expect(raw.text).toBe(SENTENCE.other);
    expect(raw.details).toBe("GlobalLock returned null");
    expect(explainError("TypeError: x is undefined").text).toBe(SENTENCE.other);
    expect(explainError("write failed (os error 9999)").text).toBe(SENTENCE.other);
    // The camera's DOMException name is read.
    if (typeof DOMException !== "undefined") expect(explainError(new DOMException("Permission denied", "NotAllowedError"), { context: "camera" }).fixes[0]).toBe("camera-privacy");
  });

  it("the sentences are the same words as Rust's (errors.rs)", () => {
    const rust = readFileSync(resolve(__dirname, "../../src-tauri/src/errors.rs"), "utf8");
    for (const [kind, s] of Object.entries(SENTENCE)) {
      if (kind === "no-contact") continue; // a front-end case: the engine did not answer
      expect(rust, kind).toContain(`"${s}"`);
      expect(rust).toContain(`"${kind}"`);
    }
  });
});
