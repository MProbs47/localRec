import { describe, expect, it } from "vitest";
import {
  type ContainerInfo,
  describeThrown,
  fileExtensionOf,
  formatDiagnosticsReport,
  probeCodecSupport,
  sniffContainer,
} from "./audioDiagnostics";
import {
  ascii,
  audioSpecificConfig,
  buildMp4,
  esds,
  mvhd,
  sampleEntry,
  trak,
  u32,
  visualSampleEntry,
} from "./audioDiagnostics.harness";

/**
 * The support case this whole module exists for turned on ONE number the
 * report didn't carry: the duration. 95.2 MB said nothing — a Teams recording's
 * bitrate varies tenfold, so the same file size is 15 minutes or three hours,
 * and only the duration says whether a whole-file decode can fit in memory at
 * all. It sits in `mvhd`, a box the walk already passes.
 */
describe("sniffContainer: duration from mvhd", () => {
  it("reads a version-0 duration as seconds (duration / timescale)", () => {
    // 2:40:11 at a 1000-tick timescale — the real interview from the report.
    const bytes = buildMp4("isom", [trak([sampleEntry("mp4a")])], {
      moovExtras: mvhd(1000, 9_611_000),
    });

    expect(sniffContainer(bytes).durationSeconds).toBeCloseTo(9611, 3);
  });

  it("reads a version-1 (64-bit) duration, where the fields shift by eight bytes", () => {
    const bytes = buildMp4("isom", [trak([sampleEntry("mp4a")])], {
      moovExtras: mvhd(48000, 48000 * 3600, 1),
    });

    expect(sniffContainer(bytes).durationSeconds).toBeCloseTo(3600, 3);
  });

  it('ignores the "unknown duration" sentinel instead of reporting 49 days', () => {
    // 0xffffffff is what a fragmented/still-being-written mp4 puts here. Taken
    // literally it would produce a nonsense estimate and a false rejection.
    const bytes = buildMp4("isom", [trak([sampleEntry("mp4a")])], {
      moovExtras: mvhd(1000, 0xffffffff),
    });

    expect(sniffContainer(bytes).durationSeconds).toBeUndefined();
  });

  it("leaves the duration absent when there is no mvhd at all", () => {
    expect(
      sniffContainer(buildMp4("isom", [trak([sampleEntry("mp4a")])])).durationSeconds,
    ).toBeUndefined();
  });

  it("never divides by a zero timescale", () => {
    const bytes = buildMp4("isom", [trak([sampleEntry("mp4a")])], { moovExtras: mvhd(0, 1000) });

    expect(sniffContainer(bytes).durationSeconds).toBeUndefined();
  });
});

describe("sniffContainer: audio channel count and sample rate", () => {
  it("reads the channel count and sample rate from the audio sample entry", () => {
    const bytes = buildMp4("M4A ", [
      trak([
        sampleEntry("mp4a", esds(0x40, audioSpecificConfig(2)), { channels: 2, sampleRate: 44100 }),
      ]),
    ]);

    const info = sniffContainer(bytes);

    expect(info.audioChannels).toBe(2);
    expect(info.audioSampleRate).toBe(44100);
  });

  it("does not mistake a video entry’s width for a channel count", () => {
    // avc1 keeps width/height where an audio entry keeps channelcount/samplerate.
    // A 1920-channel track would blow the decode estimate out by three orders.
    const bytes = buildMp4("isom", [
      trak([visualSampleEntry("avc1", 1920, 1080)]),
      trak([
        sampleEntry("mp4a", esds(0x40, audioSpecificConfig(2)), { channels: 1, sampleRate: 16000 }),
      ]),
    ]);

    const info = sniffContainer(bytes);

    expect(info.sampleFormats).toEqual(["avc1", "mp4a"]);
    expect(info.audioChannels).toBe(1);
    expect(info.audioSampleRate).toBe(16000);
  });

  it("leaves both absent when the values are implausible rather than reporting them", () => {
    const bytes = buildMp4("isom", [
      trak([sampleEntry("mp4a", [], { channels: 0, sampleRate: 0 })]),
    ]);

    const info = sniffContainer(bytes);

    expect(info.audioChannels).toBeUndefined();
    expect(info.audioSampleRate).toBeUndefined();
  });
});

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

  it("never throws on a random byte soup that looks like a box header", () => {
    // A `size` field of 0xffffffff inside something claiming to be mp4 — the
    // shape that would run a naive walker off the end of the buffer.
    const bytes = new Uint8Array([
      0xff,
      0xff,
      0xff,
      0xff,
      ...ascii("ftyp"),
      ...ascii("isom"),
      0xff,
      0xff,
      0xff,
      0xff,
    ]);

    expect(() => sniffContainer(bytes)).not.toThrow();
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
  sampleFormats: ["mp4a"],
  objectTypeIndication: 0x40,
  audioObjectType: 42,
  durationSeconds: 9611,
  audioChannels: 2,
  audioSampleRate: 44100,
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
      "container: mp4 | brand M4A | tracks mp4a | 2 ch @ 44100 Hz | oti 0x40 | aot 42 (xHE-AAC/USAC (not decodable by Chromium))",
      "duration: 2:40:11",
      "note: moov appears after mdat",
      "audio context: 16000 Hz, state suspended",
      "codecs: aac-lc=yes ac-3=no",
      "browser: Mozilla/5.0 Edg/141.0.0.0",
    ]);
  });

  it("says the duration is unknown when the container never revealed one", () => {
    const report = formatDiagnosticsReport({
      code: "AUDIO_DECODE_REJECTED",
      cause: null,
      container: { container: "mp4", sampleFormats: ["mp4a"], notes: [] },
    });

    expect(report).toContain("duration: unknown");
  });

  /**
   * Finding #6b: the report used to print a "decode needs ~X peak" cost
   * estimate (`estimateDecodeBytes`) here — deleted along with the function,
   * because it modelled a whole-file `decodeAudioData` path `audioDecode.ts`
   * no longer has. The duration line survives; the estimate does not.
   */
});

describe("formatDiagnosticsReport", () => {
  it("the duration line carries no decode-cost estimate", () => {
    const report = formatDiagnosticsReport({
      code: "AUDIO_DECODE_REJECTED",
      cause: null,
      container: { container: "mp4", sampleFormats: ["mp4a"], durationSeconds: 3600, notes: [] },
    });

    expect(report).toContain("duration: 1:00:00");
    expect(report).not.toMatch(/decode needs/);
    expect(report).not.toMatch(/peak/);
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
});

describe("formatDiagnosticsReport", () => {
  it("prints an audio object type without a parenthetical when it has no human name", () => {
    const report = formatDiagnosticsReport({
      code: "AUDIO_DECODE_REJECTED",
      cause: null,
      container: { container: "mp4", sampleFormats: ["mp4a"], audioObjectType: 7, notes: [] },
    });

    expect(report).toContain("container: mp4 | tracks mp4a | aot 7\n");
    expect(report).not.toContain("aot 7 (");
  });

  it("omits the tracks part and the codecs line when no track format or probe result exists", () => {
    const report = formatDiagnosticsReport({
      code: "AUDIO_DECODE_REJECTED",
      cause: null,
      fileExtension: ".wav",
      fileSize: 5 * 1024 ** 3,
      fileType: "audio/wav",
      container: { container: "wav", sampleFormats: [], notes: [] },
    });

    expect(report.split("\n")).toEqual([
      "localRec audio decode report",
      "code: AUDIO_DECODE_REJECTED",
      "cause: null",
      "file: .wav | 5.00 GB | audio/wav",
      "container: wav",
      "duration: unknown",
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
