import { describe, expect, it, vi } from "vitest";
import { AudioDecodeError } from "./audioDecode";
import {
  createScanProgressListener,
  DIAGNOSTIC_HEAD_BYTES,
  MAX_DURATION_SEC,
  sniffContainerHead,
} from "./fileRangeReader";
import {
  failureOf,
  fakeInput,
  fakeTrack,
  mp4Head,
  open,
  recordingDiagnose,
  sampleReader,
  smallMp4,
} from "./fileRangeReader.harness";

/** A `Blob` that records which byte ranges were actually read — the fact R6's "never reads the whole file" rests on. */
function trackedBlob(bytes: Uint8Array): { blob: Blob; slices: { start: number; end: number }[] } {
  const slices: { start: number; end: number }[] = [];
  const real = new Blob([bytes as unknown as BlobPart]);
  const blob = {
    size: real.size,
    type: "",
    slice(start = 0, end = real.size) {
      slices.push({ start, end });
      return real.slice(start, end);
    },
    arrayBuffer() {
      slices.push({ start: 0, end: real.size });
      return real.arrayBuffer();
    },
  } as unknown as Blob;
  return { blob, slices };
}

describe("createScanProgressListener", () => {
  it("turns byte reads into a monotonic 0..1 fraction", () => {
    const seen: number[] = [];
    const listen = createScanProgressListener(1000, (f) => seen.push(f));
    listen({ start: 0, end: 100 });
    listen({ start: 100, end: 400 });
    listen({ start: 0, end: 50 }); // a backwards seek must not rewind the bar
    listen({ start: 400, end: 1000 });
    expect(seen).toEqual([0.1, 0.4, 1]);
  });

  it("reports nothing when the size is unknown", () => {
    const seen: number[] = [];
    createScanProgressListener(0, (f) => seen.push(f))({ start: 0, end: 100 });
    expect(seen).toEqual([]);
  });
});

describe("sniffContainerHead", () => {
  it("identifies the container from the head slice alone", async () => {
    const { blob, slices } = trackedBlob(mp4Head(4 * DIAGNOSTIC_HEAD_BYTES));
    const info = await sniffContainerHead(blob);

    expect(info.container).toBe("mp4");
    expect(info.brand).toBe("isom");
    // The whole point: the report is built without allocating the file.
    expect(slices).toEqual([{ start: 0, end: DIAGNOSTIC_HEAD_BYTES }]);
    expect(info.notes.some((note) => note.includes("the whole file was never read"))).toBe(true);
  });

  it("carries the codec the reader reported, which a head slice alone may not contain", async () => {
    const { blob } = trackedBlob(mp4Head(2048));
    const info = await sniffContainerHead(blob, "reader reports codec ac-3");
    expect(info.notes).toContain("reader reports codec ac-3");
  });

  it("never throws when the file cannot be read", async () => {
    const blob = {
      size: 10,
      slice: () => ({ arrayBuffer: () => Promise.reject(new Error("gone")) }),
    } as unknown as Blob;
    const info = await sniffContainerHead(blob);
    expect(info.container).toBe("unreadable");
  });
});

describe("openFileRangeSource: failing closed at the seam", () => {
  it("rejects an empty file before opening anything", async () => {
    const openInput = vi.fn();
    const error = await open(new Blob([]), { openInput }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(AudioDecodeError);
    expect((error as AudioDecodeError).code).toBe("AUDIO_EMPTY_FILE");
    expect(openInput).not.toHaveBeenCalled();
  });

  it("reports a file with no audio track as a coded failure, not a type error", async () => {
    const { input, disposed } = fakeInput(null);
    const error = await open(new Blob([mp4Head(64) as unknown as BlobPart]), {
      openInput: () => input,
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(AudioDecodeError);
    expect((error as AudioDecodeError).code).toBe("AUDIO_NO_AUDIO_TRACK");
    expect(disposed.count).toBe(1);
  });

  it("reports a structurally malformed container as a coded failure, not a raw throw", async () => {
    const openInput = () => {
      throw new Error("Assertion failed: unexpected EBML id");
    };
    const error = await open(new Blob([mp4Head(64) as unknown as BlobPart]), { openInput }).catch(
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(AudioDecodeError);
    expect((error as AudioDecodeError).code).toBe("AUDIO_DECODE_REJECTED");
    expect((error as AudioDecodeError).message).toContain("unexpected EBML id");
  });

  it("reports a zero-duration file as the existing empty-file failure", async () => {
    const { input } = fakeInput(fakeTrack({ computeDuration: async () => 0 }));
    const error = await open(new Blob([mp4Head(64) as unknown as BlobPart]), {
      openInput: () => input,
    }).catch((e: unknown) => e);

    expect((error as AudioDecodeError).code).toBe("AUDIO_EMPTY_FILE");
  });
});

describe("openFileRangeSource: failing closed at the seam", () => {
  it("rejects a declared duration beyond the cap before any range is requested", async () => {
    const createSampleReader = vi.fn();
    const { input, disposed } = fakeInput(
      fakeTrack({ computeDuration: async () => MAX_DURATION_SEC + 1 }),
    );

    const error = await open(new Blob([mp4Head(64) as unknown as BlobPart]), {
      openInput: () => input,
      createSampleReader,
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(AudioDecodeError);
    expect((error as AudioDecodeError).code).toBe("AUDIO_DECODE_REJECTED");
    // The declared duration is what a support report needs to say the file
    // claimed — otherwise "beyond the cap" is unfalsifiable from the report alone.
    expect((error as AudioDecodeError).message).toContain(String(MAX_DURATION_SEC + 1));
    // No sink was ever built and no range loop ever started for a duration
    // this reader refuses to trust.
    expect(createSampleReader).not.toHaveBeenCalled();
    expect(disposed.count).toBe(1);
  });

  it("opens a file whose declared duration sits just under the cap", async () => {
    const { input } = fakeInput(fakeTrack({ computeDuration: async () => MAX_DURATION_SEC - 1 }));
    const { read } = sampleReader(0); // duration only matters for the gate here, not for reading ranges

    const source = await open(new Blob([mp4Head(64) as unknown as BlobPart]), {
      openInput: () => input,
      createSampleReader: () => read,
    });

    expect(source.durationMs).toBe((MAX_DURATION_SEC - 1) * 1000);
  });
});

describe("openFileRangeSource: failing closed at the seam", () => {
  it("names the codec when the platform cannot decode it, before any range is requested (R6)", async () => {
    const createSampleReader = vi.fn();
    const { input, disposed } = fakeInput(
      fakeTrack({
        codec: "ac-3",
        canDecode: async () => false,
        getCodecParameterString: async () => "ac-3",
      }),
    );

    const error = await open(new Blob([mp4Head(64) as unknown as BlobPart]), {
      openInput: () => input,
      createSampleReader,
    }).catch((e: unknown) => e);

    expect((error as AudioDecodeError).code).toBe("AUDIO_DECODE_REJECTED");
    expect((error as AudioDecodeError).message).toContain("ac-3");
    // No sink was ever built, so no byte of audio was decoded to find this out.
    expect(createSampleReader).not.toHaveBeenCalled();
    expect(disposed.count).toBe(1);
  });

  it("attaches the diagnostic report without ever reading the whole file (R6)", async () => {
    const { blob, slices } = trackedBlob(mp4Head(4 * DIAGNOSTIC_HEAD_BYTES));
    const { input } = fakeInput(fakeTrack({ codec: "ac-3", canDecode: async () => false }));
    const diagnose = vi.fn(
      async (_blob: Blob, failure: { container?: { container: string; notes: string[] } }) =>
        `container=${failure.container?.container} notes=${failure.container?.notes.join("|")}`,
    );

    const error = (await open(blob, { openInput: () => input, diagnose }).catch(
      (e: unknown) => e,
    )) as AudioDecodeError;

    expect(error.details).toContain("container=mp4");
    expect(error.details).toContain("reader reports codec ac-3");
    // Only the bounded head slice was ever requested — never `arrayBuffer()`
    // over the whole blob, which is the allocation this failure exists to
    // explain in the first place.
    expect(slices).toEqual([{ start: 0, end: DIAGNOSTIC_HEAD_BYTES }]);
  });
});

describe("openFileRangeSource: failing closed at the seam", () => {
  it("does not let a diagnostics failure mask the real failure", async () => {
    const { input } = fakeInput(fakeTrack({ canDecode: async () => false }));
    const diagnose = vi.fn(async () => {
      throw new Error("diagnostics blew up");
    });

    const error = (await open(new Blob([mp4Head(64) as unknown as BlobPart]), {
      openInput: () => input,
      diagnose,
    }).catch((e: unknown) => e)) as AudioDecodeError;

    expect(error.code).toBe("AUDIO_DECODE_REJECTED");
    expect(error.details).toBeUndefined();
  });
});

describe("openFileRangeSource: open-sequence failure reports", () => {
  it("attaches the report to an empty-file failure without ever opening an input", async () => {
    const openInput = vi.fn();
    const { diagnose, failures } = recordingDiagnose();

    const error = (await open(new Blob([]), { openInput, diagnose }).catch(
      (e: unknown) => e,
    )) as AudioDecodeError;

    expect(error.code).toBe("AUDIO_EMPTY_FILE");
    expect(error.details).toBe("the report");
    expect(failures.map((f) => f.code)).toEqual(["AUDIO_EMPTY_FILE"]);
    expect(openInput).not.toHaveBeenCalled();
  });

  it("attaches the report to a no-audio-track failure and says nothing about a codec", async () => {
    const { input, disposed } = fakeInput(null);
    const { diagnose, failures } = recordingDiagnose();

    const error = await failureOf(input, { diagnose });

    expect(error.code).toBe("AUDIO_NO_AUDIO_TRACK");
    expect(error.details).toBe("the report");
    expect(failures[0].notes.some((note) => note.includes("reader reports codec"))).toBe(false);
    expect(disposed.count).toBe(1);
  });

  it("keeps the thrown cause and the report when opening the input itself throws", async () => {
    const thrown = new Error("Assertion failed: unexpected EBML id");
    const { diagnose, failures } = recordingDiagnose();

    const error = (await open(smallMp4, {
      openInput: () => {
        throw thrown;
      },
      diagnose,
    }).catch((e: unknown) => e)) as AudioDecodeError;

    expect(error.code).toBe("AUDIO_DECODE_REJECTED");
    expect(error.cause).toBe(thrown);
    expect(error.details).toBe("the report");
    expect(failures[0].cause).toBe(thrown);
  });
});

describe("openFileRangeSource: track lookup failures", () => {
  it("disposes the input when reading the primary track throws a raw error", async () => {
    const { input, disposed } = fakeInput(null, {
      getPrimaryAudioTrack: async () => {
        throw new Error("moov atom missing");
      },
    });

    const error = await failureOf(input);

    expect(error.code).toBe("AUDIO_DECODE_REJECTED");
    expect(error.message).toContain("moov atom missing");
    expect(disposed.count).toBe(1);
  });

  it("disposes the input and attaches the report when the track lookup throws an already-coded error", async () => {
    const coded = new AudioDecodeError("AUDIO_NO_AUDIO_TRACK", "already coded");
    const { input, disposed } = fakeInput(null, {
      getPrimaryAudioTrack: async () => {
        throw coded;
      },
    });
    const { diagnose, failures } = recordingDiagnose();

    const error = await failureOf(input, { diagnose });

    expect(error.code).toBe("AUDIO_NO_AUDIO_TRACK");
    expect(error.message).toBe(coded.message);
    expect(error.cause).toBe(coded);
    expect(error.details).toBe("the report");
    expect(failures).toHaveLength(1);
    expect(failures[0].code).toBe("AUDIO_NO_AUDIO_TRACK");
    expect(disposed.count).toBe(1);
  });

  it("reports a missing audio track exactly once", async () => {
    const { input, disposed } = fakeInput(null);
    const { diagnose, failures } = recordingDiagnose();

    await failureOf(input, { diagnose });

    expect(failures).toHaveLength(1);
    expect(disposed.count).toBe(1);
  });
});

describe("openFileRangeSource: duration failures", () => {
  it("reports a duration computation that throws as a rejection and disposes the input", async () => {
    const { input, disposed } = fakeInput(
      fakeTrack({
        computeDuration: async () => {
          throw new Error("cluster walk failed");
        },
      }),
    );
    const { diagnose, failures } = recordingDiagnose();

    const error = await failureOf(input, { diagnose });

    expect(error.code).toBe("AUDIO_DECODE_REJECTED");
    expect(error.message).toContain("cluster walk failed");
    expect(error.details).toBe("the report");
    // The track was readable, so the codec is already in the report.
    expect(failures[0].notes).toContain("reader reports codec aac (mp4a.40.2)");
    expect(disposed.count).toBe(1);
  });

  it.each([
    ["zero", 0],
    ["negative", -3],
    ["not-a-number", Number.NaN],
  ])(
    "reports a %s duration as an empty file, with the report and a disposed input",
    async (_label, duration) => {
      const { input, disposed } = fakeInput(fakeTrack({ computeDuration: async () => duration }));
      const { diagnose, failures } = recordingDiagnose();

      const error = await failureOf(input, { diagnose });

      expect(error.code).toBe("AUDIO_EMPTY_FILE");
      expect(error.message).toContain(`the audio track reports a duration of ${duration} s`);
      expect(error.details).toBe("the report");
      expect(failures.map((f) => f.code)).toEqual(["AUDIO_EMPTY_FILE"]);
      expect(disposed.count).toBe(1);
    },
  );

  it("attaches the report to a beyond-the-cap failure", async () => {
    const { input } = fakeInput(fakeTrack({ computeDuration: async () => MAX_DURATION_SEC + 1 }));
    const { diagnose, failures } = recordingDiagnose();

    const error = await failureOf(input, { diagnose });

    expect(error.code).toBe("AUDIO_DECODE_REJECTED");
    expect(error.details).toBe("the report");
    expect(failures.map((f) => f.code)).toEqual(["AUDIO_DECODE_REJECTED"]);
  });
});
