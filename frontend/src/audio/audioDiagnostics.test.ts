import { describe, expect, it } from "vitest";
import { formatDiagnosticsReport, sniffContainer } from "./audioDiagnostics";
import {
  ascii,
  audioSpecificConfig,
  box,
  box64,
  buildMp4,
  esds,
  sampleEntry,
  trak,
  u32,
} from "./audioDiagnostics.harness";

// --- container sniffing ---------------------------------------------------

describe("sniffContainer: mp4 family", () => {
  it("reports the brand and the audio track fourcc for an AAC-LC m4a", () => {
    const bytes = buildMp4("M4A ", [
      trak([sampleEntry("mp4a", esds(0x40, audioSpecificConfig(2)))]),
    ]);

    const info = sniffContainer(bytes);

    expect(info.container).toBe("mp4");
    expect(info.brand).toBe("M4A ");
    expect(info.sampleFormats).toEqual(["mp4a"]);
    expect(info.objectTypeIndication).toBe(0x40);
    expect(info.audioObjectType).toBe(2); // AAC-LC
    expect(info.notes).toEqual([]);
  });

  it("names every track format of a video mp4, video and audio alike", () => {
    const bytes = buildMp4("isom", [
      trak([sampleEntry("avc1")]),
      trak([sampleEntry("mp4a", esds(0x40, audioSpecificConfig(2)))]),
    ]);

    expect(sniffContainer(bytes).sampleFormats).toEqual(["avc1", "mp4a"]);
  });

  it("surfaces an AC-3 audio track — the case a filename and MIME type both hide", () => {
    // The remux-keeps-the-codec case: an `.m4a` reported as `audio/mp4` whose
    // actual track Chromium cannot decode.
    const bytes = buildMp4("M4A ", [trak([sampleEntry("ac-3")])]);

    const info = sniffContainer(bytes);

    expect(info.sampleFormats).toEqual(["ac-3"]);
    expect(info.audioObjectType).toBeUndefined(); // no esds in an AC3SampleEntry
  });

  it("decodes the escaped audio object type of xHE-AAC (42), not just the 5-bit ones", () => {
    const bytes = buildMp4("M4A ", [
      trak([sampleEntry("mp4a", esds(0x40, audioSpecificConfig(42)))]),
    ]);

    expect(sniffContainer(bytes).audioObjectType).toBe(42);
  });
});

describe("sniffContainer: mp4 family", () => {
  it("finds moov when it sits AFTER mdat (ffmpeg default without +faststart)", () => {
    const bytes = buildMp4(
      "isom",
      [trak([sampleEntry("mp4a", esds(0x40, audioSpecificConfig(5)))])],
      {
        moovLast: true,
      },
    );

    const info = sniffContainer(bytes);

    expect(info.sampleFormats).toEqual(["mp4a"]);
    expect(info.audioObjectType).toBe(5); // HE-AAC
    expect(info.notes).toEqual([]);
  });

  it("steps over a 64-bit mdat header without losing the boxes behind it", () => {
    const bytes = buildMp4("isom", [trak([sampleEntry("mp4a")])], {
      moovLast: true,
      mdat: box64("mdat", new Array(32).fill(0x22)),
    });

    expect(sniffContainer(bytes).sampleFormats).toEqual(["mp4a"]);
  });

  it("reports a truncated file as a note instead of parsing past its end", () => {
    const full = buildMp4("isom", [trak([sampleEntry("mp4a")])], { moovLast: true });
    const cut = full.subarray(0, full.byteLength - 20); // an interrupted writer's leftover

    const info = sniffContainer(cut);

    expect(info.container).toBe("mp4");
    expect(info.notes.join(" ")).toMatch(/truncated or misdeclared/);
    expect(info.sampleFormats).toEqual([]);
  });

  /**
   * Finding #6a: `fileRangeReader.ts`'s `sniffContainerHead` only ever reads
   * the first `DIAGNOSTIC_HEAD_BYTES` (1 MiB) of a file before falling back
   * to it in a failure report. Its `mdat` (routinely the biggest box, and
   * usually last) extends past that boundary on any real recording over
   * 1 MiB — which used to read, byte-for-byte, exactly like the "truncated
   * or misdeclared" case above. `sliced: true` is what tells the copy-paste
   * support report the file was never fully read, so it must not accuse an
   * intact file of corruption.
   */
});

describe("sniffContainer: mp4 family", () => {
  it("the same over-boundary box, when the bytes are a bounded head slice, is worded as unread — not corrupt", () => {
    const full = buildMp4("isom", [trak([sampleEntry("mp4a")])], { moovLast: true });
    const cut = full.subarray(0, full.byteLength - 20); // identical byte shape to the truncated-file test above

    const info = sniffContainer(cut, /* sliced */ true);

    expect(info.container).toBe("mp4");
    expect(info.notes.join(" ")).not.toMatch(/truncated or misdeclared/);
    expect(info.notes.join(" ")).toMatch(/sniffed head slice/);
  });

  it("says so when there is no stsd at all rather than reporting a healthy-looking mp4", () => {
    const bytes = new Uint8Array([
      ...box("ftyp", [...ascii("isom"), ...u32(512)]),
      ...box("mdat", new Array(32).fill(0)),
    ]);

    const info = sniffContainer(bytes);

    expect(info.sampleFormats).toEqual([]);
    expect(info.notes.join(" ")).toMatch(/no stsd sample entry/);
  });

  it("reports a 64-bit box header cut off mid-field and stops the walk there", () => {
    const bytes = new Uint8Array([
      ...box("ftyp", [...ascii("isom"), ...u32(512)]),
      ...u32(1), // size 1 = "a 64-bit largesize follows" ...
      ...ascii("mdat"),
      ...u32(0), // ... but only half of it is there
    ]);

    const info = sniffContainer(bytes);

    expect(info.container).toBe("mp4");
    expect(info.notes).toEqual([
      "64-bit header of box 'mdat' is truncated",
      "no stsd sample entry found — moov missing or unreadable",
    ]);
  });
});

describe("sniffContainer: mp4 family", () => {
  it("treats a box declaring size 0 as running to the end of the file and still reads inside it", () => {
    const moovToEnd = [...u32(0), ...ascii("moov"), ...trak([sampleEntry("mp4a")])];
    const bytes = new Uint8Array([...box("ftyp", [...ascii("isom"), ...u32(512)]), ...moovToEnd]);

    const info = sniffContainer(bytes);

    expect(info.sampleFormats).toEqual(["mp4a"]);
    expect(info.notes).toEqual([]);
  });

  it.each([
    ["a 32-bit size below the header length", [...u32(4), ...ascii("free"), 0, 0, 0, 0], 4],
    [
      "a 64-bit largesize below the 16-byte header",
      [...u32(1), ...ascii("free"), ...u32(0), ...u32(10)],
      10,
    ],
  ])(
    "reports %s as an invalid size, with the same wording for a sliced head",
    (_label, body, size) => {
      const bytes = new Uint8Array([...box("ftyp", [...ascii("isom"), ...u32(512)]), ...body]);

      for (const sliced of [false, true]) {
        const info = sniffContainer(bytes, sliced);

        expect(info.notes).toEqual([
          `box 'free' declares an invalid size (${size} bytes)`,
          "no stsd sample entry found — moov missing or unreadable",
        ]);
      }
    },
  );
});

describe("sniffContainer: mp4 family", () => {
  it("notes an stsd entry that declares fewer than 8 bytes, keeps the format it read and stops that stsd", () => {
    const brokenStsd = box("stsd", [
      ...[0x00, 0x00, 0x00, 0x00],
      ...u32(2), // entry_count
      ...u32(4), // first entry: size below its own header
      ...ascii("mp4a"),
      ...[0, 0, 0, 0],
    ]);
    const bytes = buildMp4("isom", [
      box("trak", box("mdia", box("minf", box("stbl", brokenStsd)))),
    ]);

    const info = sniffContainer(bytes);

    expect(info.sampleFormats).toEqual(["mp4a"]);
    expect(info.notes).toEqual(["stsd entry 0 declares 4 bytes (invalid)"]);
  });

  it("never throws on an esds cut off at the end of the file — the failure is a note, not an exception", () => {
    // ES_Descriptor whose flags announce a URL, with the file ending right there.
    const cutEsds = box("esds", [0x00, 0x00, 0x00, 0x00, 0x03, 0x05, 0x00, 0x01, 0x40]);
    const bytes = buildMp4("isom", [trak([sampleEntry("mp4a", cutEsds)])], { moovLast: true });
    const parse = () => sniffContainer(bytes);

    expect(parse).not.toThrow();
    const info = parse();
    expect(info.container).toBe("mp4");
    expect(info.sampleFormats).toEqual(["mp4a"]);
    expect(info.notes).toHaveLength(1);
    expect(info.notes[0]).toMatch(/^container sniff failed: RangeError: /);
    expect(
      formatDiagnosticsReport({ code: "AUDIO_DECODE_REJECTED", cause: null, container: info }),
    ).toContain(`note: ${info.notes[0]}`);
  });
});
