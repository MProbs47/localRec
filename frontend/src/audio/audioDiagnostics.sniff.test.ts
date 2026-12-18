import { describe, expect, it } from "vitest";
import {
  type ContainerInfo,
  collectAudioDecodeDiagnostics,
  describeThrown,
  fileExtensionOf,
  formatDiagnosticsReport,
  probeCodecSupport,
  sniffContainer,
} from "./audioDiagnostics";
import { ascii, u32 } from "./audioDiagnostics.harness";

describe("sniffContainer: other containers and non-audio input", () => {
  it.each([
    ["wav", [...ascii("RIFF"), ...u32(36), ...ascii("WAVEfmt ")]],
    ["ogg", [...ascii("OggS"), 0, 2, 0, 0, 0, 0, 0, 0]],
    ["flac", [...ascii("fLaC"), 0, 0, 0, 34, 0, 0, 0, 0]],
    ["matroska", [0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]],
    ["mp3", [...ascii("ID3"), 3, 0, 0, 0, 0, 0, 0, 0, 0]],
  ])("identifies %s from its magic bytes", (expected, header) => {
    expect(sniffContainer(new Uint8Array(header)).container).toBe(expected);
  });

  it("identifies mp4 and its brand from the ftyp box", () => {
    const info = sniffContainer(
      new Uint8Array([0, 0, 0, 0x18, ...ascii("ftyp"), ...ascii("M4A ")]),
    );

    expect(info.container).toBe("mp4");
    expect(info.brand).toBe("M4A ");
  });

  it("reports unrecognised magic bytes verbatim rather than guessing", () => {
    const info = sniffContainer(new Uint8Array([0xde, 0xad, 0xbe, 0xef, 1, 2, 3, 4, 5, 6, 7, 8]));

    expect(info.container).toBe("unknown");
    expect(info.notes.join(" ")).toContain("de ad be ef");
  });

  it("calls a frame-sync header without an ID3 tag mp3-or-adts, and only when the sync bits are all set", () => {
    const sync = sniffContainer(new Uint8Array([0xff, 0xf1, 0x50, 0x80, 0, 0, 0, 0, 0, 0, 0, 0]));
    const noSync = sniffContainer(new Uint8Array([0xff, 0x1f, 0x50, 0x80, 0, 0, 0, 0, 0, 0, 0, 0]));

    expect(sync.container).toBe("mp3-or-adts");
    expect(sync.notes).toEqual([]);
    expect(noSync.container).toBe("unknown");
    expect(noSync.notes).toEqual(["unrecognised magic bytes ff 1f 50 80 00 00 00 00"]);
  });

  it("never throws on a file too short to identify", () => {
    const info = sniffContainer(new Uint8Array([1, 2, 3]));

    expect(info.container).toBe("unknown");
    expect(info.notes.join(" ")).toMatch(/too short/);
  });
});

// --- codec probe ----------------------------------------------------------

describe("probeCodecSupport", () => {
  it("maps each probed label to what the browser claims", () => {
    // The Windows-N-edition shape: no AAC at all, while WebM/Opus is fine.
    const support = probeCodecSupport({
      MediaSource: { isTypeSupported: (type) => type.includes("webm") },
    });

    expect(support).not.toBeNull();
    expect(support!["aac-lc"]).toBe(false);
    expect(support!["opus-webm"]).toBe(true);
    expect(support!["ac-3"]).toBe(false);
  });

  it('returns null when there is no MediaSource to ask, rather than inventing a "no"', () => {
    expect(probeCodecSupport({})).toBeNull();
  });

  it("counts a throwing isTypeSupported as unsupported and still returns the other codecs", () => {
    const support = probeCodecSupport({
      MediaSource: {
        isTypeSupported: (type) => {
          if (type.includes("mp4a.40.2")) throw new TypeError("bad codec string");
          return true;
        },
      },
    });

    expect(support!["aac-lc"]).toBe(false);
    expect(support!.mp3).toBe(true);
  });
});

// --- report formatting ----------------------------------------------------

describe("describeThrown", () => {
  it("keeps a DOMException name, which is the discriminating half", () => {
    expect(describeThrown(new DOMException("Unable to decode audio data", "EncodingError"))).toBe(
      "EncodingError: Unable to decode audio data",
    );
  });

  it("survives a non-Error throw and an absent cause", () => {
    expect(describeThrown("plain string")).toBe("plain string");
    expect(describeThrown(undefined)).toBe("(none)");
  });

  it("reports only the message when an Error carries an empty name", () => {
    const nameless = new Error("decoder gave up");
    nameless.name = "";

    expect(describeThrown(nameless)).toBe("decoder gave up");
  });
});

const container: ContainerInfo = {
  container: "mp4",
  brand: "M4A ",
  notes: ["moov appears after mdat"],
};

describe("formatDiagnosticsReport", () => {
  it("renders every collected fact as its own readable line", () => {
    const report = formatDiagnosticsReport({
      code: "AUDIO_DECODE_REJECTED",
      cause: new DOMException("Unable to decode audio data", "EncodingError"),
      fileExtension: ".m4a",
      fileSize: 78 * 1024 * 1024,
      fileType: "audio/mp4",
      container,
      codecSupport: { "aac-lc": true, "ac-3": false },
      audioContext: "16000 Hz, state suspended",
      userAgent: "Mozilla/5.0 Edg/141.0.0.0",
    });

    expect(report.split("\n")).toEqual([
      "localRec audio decode report",
      "code: AUDIO_DECODE_REJECTED",
      "cause: EncodingError: Unable to decode audio data",
      "file: .m4a | 78.0 MB | audio/mp4",
      "container: mp4 | brand M4A",
      "note: moov appears after mdat",
      "audio context: 16000 Hz, state suspended",
      "codecs: aac-lc=yes ac-3=no",
      "browser: Mozilla/5.0 Edg/141.0.0.0",
    ]);
  });

  it("still produces a usable report when almost nothing could be collected", () => {
    const report = formatDiagnosticsReport({
      code: "AUDIO_READ_FAILED",
      cause: undefined,
      fileSize: 0,
    });

    expect(report).toContain("code: AUDIO_READ_FAILED");
    expect(report).toContain("cause: (none)");
    expect(report).toContain("file: (no extension) | 0 bytes | (no MIME type)");
  });

  it("omits the brand, notes and codecs lines when none were collected", () => {
    const report = formatDiagnosticsReport({
      code: "AUDIO_DECODE_REJECTED",
      cause: null,
      fileExtension: ".wav",
      fileSize: 5 * 1024 ** 3,
      fileType: "audio/wav",
      container: { container: "wav", notes: [] },
    });

    expect(report.split("\n")).toEqual([
      "localRec audio decode report",
      "code: AUDIO_DECODE_REJECTED",
      "cause: null",
      "file: .wav | 5.00 GB | audio/wav",
      "container: wav",
    ]);
  });
});

describe("formatDiagnosticsReport", () => {
  it("says the codec probe was impossible instead of omitting the line", () => {
    // "codecs: (nothing)" and "no codecs line at all" read identically to a
    // reader; only one of them is honest about WHY.
    const report = formatDiagnosticsReport({
      code: "AUDIO_CONTEXT_FAILED",
      cause: null,
      codecSupport: null,
    });

    expect(report).toContain("codecs: no MediaSource to probe");
  });

  it("reports the audio-context failure line — the fact that separates a bad device from a bad file", () => {
    const report = formatDiagnosticsReport({
      code: "AUDIO_CONTEXT_FAILED",
      cause: new DOMException("no audio device", "NotSupportedError"),
      audioContext: "could not be opened — NotSupportedError: no audio device",
    });

    expect(report).toContain(
      "audio context: could not be opened — NotSupportedError: no audio device",
    );
  });
});

// B-1 (code review fix round, closed twice): `lastIndexOf('.')` alone treats
// a dotfile's leading dot, or a person's-name-before-the-real-extension, as
// "the extension" and emits the rest of the name whole. A SHAPE check
// (short, alphanumeric) turned out to be an insufficient fix on its own — a
// short surname like "Meier" is exactly as shape-valid as a real extension,
// so it could still leak. `fileExtensionOf` now checks membership in a
// CLOSED allowlist instead: the only derivation that can never emit free
// text, because nothing outside the fixed list can ever come out.
describe("fileExtensionOf", () => {
  const cases: Array<[string | undefined, string | undefined]> = [
    ["Besprechung.m4a", ".m4a"],
    ["archive.tar.gz", undefined], // .gz is a real extension, just not an audio/av one — not in the allowlist
    ["audio.WAV", ".wav"], // normalized to lowercase
    ["Aufnahme.MP3", ".mp3"], // normalized to lowercase
    [undefined, undefined],
    ["", undefined],
    ["Meier", undefined], // no dot at all
    [".hidden", undefined], // dotIndex 0 — a dotfile, not an extension
    [".Kündigungsgespräch Meier", undefined], // same shape, a hostile name
    // The allowlist is the whole point: "Meier" is shape-valid (short,
    // alphanumeric) but is not a real extension, so it is not IN the list —
    // no fallback that lets it through, in any case.
    ["notes.Meier", undefined],
    ["notes.MEIER", undefined],
    ["recording.", undefined], // trailing dot, nothing after it
    ["file.toolongforanextension", undefined], // not a real extension either
  ];

  for (const [input, expected] of cases) {
    it(`${JSON.stringify(input)} → ${JSON.stringify(expected)}`, () => {
      expect(fileExtensionOf(input)).toBe(expected);
    });
  }
});

describe("collectAudioDecodeDiagnostics: privacy of the cause", () => {
  it("keeps the file's own name out of the report", async () => {
    const name = "Kündigungsgespräch Meier.mp4";
    const file = new File([new Uint8Array(16)], name, { type: "video/mp4" });

    const report = await collectAudioDecodeDiagnostics(file, {
      code: "AUDIO_DECODE_REJECTED",
      cause: new Error(`cannot read ${name}`),
      container: { container: "mp4", notes: [] },
    });

    for (const secret of ["Kündigungsgespräch", "Meier"]) expect(report).not.toContain(secret);
    expect(report).toContain("cause: Error: cannot read (file)");
  });
});
