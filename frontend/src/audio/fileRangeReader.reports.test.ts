import { describe, expect, it, vi } from "vitest";
import { AudioDecodeError } from "./audioDecode";
import { collectAudioDecodeDiagnostics } from "./audioDiagnostics";
import {
  type MediaInputLike,
  type OpenFileRangeSourceOptions,
  openProductionRangeSource,
} from "./fileRangeReader";
import {
  collect,
  failureOf,
  fakeInput,
  fakeTrack,
  mp4Head,
  open,
  recordingDiagnose,
  sampleReader,
} from "./fileRangeReader.harness";
import type { DecodedSampleLike } from "./pcmRangeSource";

describe("openFileRangeSource: canDecode failures", () => {
  it("reports a canDecode() that throws as a rejection carrying the cause", async () => {
    const thrown = new Error("decoder probe crashed");
    const createSampleReader = vi.fn();
    const { input, disposed } = fakeInput(
      fakeTrack({
        canDecode: async () => {
          throw thrown;
        },
      }),
    );

    const error = await failureOf(input, { createSampleReader });

    expect(error.code).toBe("AUDIO_DECODE_REJECTED");
    expect(error.message).toContain("decoder probe crashed");
    expect(error.cause).toBe(thrown);
    expect(createSampleReader).not.toHaveBeenCalled();
    expect(disposed.count).toBe(1);
  });

  it("still throws the coded failure when disposing the input rejects", async () => {
    const { input } = fakeInput(null, {
      dispose: async () => {
        throw new Error("already closed");
      },
    });

    const error = await failureOf(input);

    expect(error.code).toBe("AUDIO_NO_AUDIO_TRACK");
  });
});

describe("openFileRangeSource: codec line in the report", () => {
  it("names the codec with its parameter string in the report", async () => {
    const { input } = fakeInput(fakeTrack({ canDecode: async () => false }));
    const { diagnose, failures } = recordingDiagnose();

    const error = await failureOf(input, { diagnose });

    expect(error.message).toContain(
      "this browser cannot decode reader reports codec aac (mp4a.40.2)",
    );
    expect(failures[0].notes).toContain("reader reports codec aac (mp4a.40.2)");
  });

  it("names the bare codec when the reader has no parameter string", async () => {
    const { input } = fakeInput(
      fakeTrack({ canDecode: async () => false, getCodecParameterString: async () => null }),
    );
    const { diagnose, failures } = recordingDiagnose();

    await failureOf(input, { diagnose });

    expect(failures[0].notes).toContain("reader reports codec aac");
  });

  it("calls the codec unknown when the reader reports neither codec nor parameters", async () => {
    const { input } = fakeInput(
      fakeTrack({
        codec: null,
        canDecode: async () => false,
        getCodecParameterString: async () => null,
      }),
    );
    const { diagnose, failures } = recordingDiagnose();

    await failureOf(input, { diagnose });

    expect(failures[0].notes).toContain("reader reports codec unknown");
  });
});

describe("openFileRangeSource: codec line fallbacks", () => {
  it("falls back to the bare codec name when the parameter string lookup throws", async () => {
    const { input } = fakeInput(
      fakeTrack({
        canDecode: async () => false,
        getCodecParameterString: async () => {
          throw new Error("no parameters");
        },
      }),
    );
    const { diagnose, failures } = recordingDiagnose();

    await failureOf(input, { diagnose });

    expect(failures[0].notes).toContain("reader reports codec aac");
  });

  it("uses a generic codec phrase when nothing about the codec could be read", async () => {
    const { input } = fakeInput(
      fakeTrack({
        codec: null,
        canDecode: async () => false,
        getCodecParameterString: async () => {
          throw new Error("no parameters");
        },
      }),
    );
    const { diagnose, failures } = recordingDiagnose();

    const error = await failureOf(input, { diagnose });

    expect(error.message).toContain("this browser cannot decode the file’s audio codec");
    expect(failures[0].notes.some((note) => note.includes("reader reports codec"))).toBe(false);
  });
});

describe("openFileRangeSource: file names in open failures", () => {
  it("puts no file name into the message or report of an open failure", async () => {
    const named = new File([mp4Head(64) as unknown as BlobPart], "geheim-meeting.mp4", {
      type: "video/mp4",
    });
    const { input } = fakeInput(null);

    const error = (await open(named, {
      openInput: () => input,
      diagnose: collectAudioDecodeDiagnostics,
    }).catch((e: unknown) => e)) as AudioDecodeError;

    expect(error.code).toBe("AUDIO_NO_AUDIO_TRACK");
    expect(error.details).toContain("mp4");
    for (const text of [error.message, error.details ?? ""]) {
      expect(text).not.toContain("geheim");
      expect(text).not.toContain("meeting");
    }
  });
});

describe("openFileRangeSource: scan progress wiring", () => {
  const file = new Blob([mp4Head(64) as unknown as BlobPart]);

  async function openWith(
    inputOverrides: Partial<MediaInputLike>,
    options: OpenFileRangeSourceOptions = {},
  ) {
    const { input } = fakeInput(fakeTrack(), inputOverrides);
    const { read } = sampleReader(30);
    return open(file, { openInput: () => input, createSampleReader: () => read, ...options });
  }

  it("does not subscribe to byte reads when no scan progress callback is given", async () => {
    const onRead = vi.fn(() => () => {});

    await openWith({ getSizeOrNull: async () => 1000, onRead });

    expect(onRead).not.toHaveBeenCalled();
  });

  it("does not subscribe when the input cannot report its size", async () => {
    const onRead = vi.fn(() => () => {});

    await openWith({ onRead }, { onScanProgress: () => {} });

    expect(onRead).not.toHaveBeenCalled();
  });

  it("does not subscribe when the size is unknown", async () => {
    const onRead = vi.fn(() => () => {});

    await openWith({ getSizeOrNull: async () => null, onRead }, { onScanProgress: () => {} });

    expect(onRead).not.toHaveBeenCalled();
  });

  it("still opens the source when wiring the scan progress throws", async () => {
    const source = await openWith(
      {
        getSizeOrNull: async () => {
          throw new Error("size unavailable");
        },
        onRead: () => () => {},
      },
      { onScanProgress: () => {} },
    );

    expect(source.durationMs).toBe(30_000);
  });
});

describe("openFileRangeSource: range failure reports and disposal", () => {
  const file = new Blob([mp4Head(64) as unknown as BlobPart]);
  const failingRead = async function* (): AsyncIterable<DecodedSampleLike> {
    yield* [];
    throw new Error("disk read failed");
  };

  async function failedRanges(diagnose?: OpenFileRangeSourceOptions["diagnose"]) {
    const { input } = fakeInput(fakeTrack({ computeDuration: async () => 20 }));
    const source = await open(file, {
      openInput: () => input,
      createSampleReader: () => failingRead,
      rangeLengthSec: 10,
      diagnose,
    });
    return collect(source.ranges());
  }

  it("leaves the failed range without details when no diagnose collector is supplied", async () => {
    const ranges = await failedRanges();

    expect(ranges.map((r) => r.index)).toEqual([0, 1]);
    expect(ranges[0].error?.message).toContain("range 0");
    expect(ranges[0].error?.details).toBeUndefined();
  });

  it("still yields every range when the diagnose collector throws for a failed range", async () => {
    const ranges = await failedRanges(async () => {
      throw new Error("diagnostics blew up");
    });

    expect(ranges.map((r) => r.index)).toEqual([0, 1]);
    expect(ranges[0].error?.details).toBeUndefined();
    expect(ranges[1].error?.details).toBeUndefined();
  });

  it("hands the collector the range-failure code, the cause and a note naming the range", async () => {
    const seen: { code: string; cause?: unknown; notes: string[] }[] = [];
    const ranges = await failedRanges(async (_blob, failure) => {
      seen.push({
        code: failure.code,
        cause: failure.cause,
        notes: [...(failure.container?.notes ?? [])],
      });
      return "the report";
    });

    expect(seen).toHaveLength(1);
    expect(seen[0].code).toBe("AUDIO_RANGE_READ_FAILED");
    expect(seen[0].cause).toBeInstanceOf(Error);
    expect(seen[0].notes).toContain("reader reports codec aac (mp4a.40.2)");
    expect(seen[0].notes).toContain("failed while reading range 0 (0.0–10.0 s)");
    expect(ranges[0].error?.details).toBe("the report");
  });
});

describe("openFileRangeSource: disposal after a rejecting input", () => {
  const file = new Blob([mp4Head(64) as unknown as BlobPart]);

  it("swallows a rejecting input when the caller disposes", async () => {
    const { input } = fakeInput(fakeTrack(), {
      dispose: async () => {
        throw new Error("already closed");
      },
    });
    const { read } = sampleReader(10);
    const source = await open(file, { openInput: () => input, createSampleReader: () => read });

    await expect(source.dispose()).resolves.toBeUndefined();
  });
});

describe("openProductionRangeSource", () => {
  it("fails closed with a coded, name-free report on bytes no demuxer recognises", async () => {
    // Real mediabunny demuxing of garbage; no WebCodecs is reached because the
    // open fails before any track exists. Real decoding stays unverifiable here.
    const named = new File([new Uint8Array(256).fill(7)], "geheim-meeting.mp4", {
      type: "video/mp4",
    });

    const error = (await openProductionRangeSource(named, { onScanProgress: () => {} }).catch(
      (e: unknown) => e,
    )) as AudioDecodeError;

    expect(error).toBeInstanceOf(AudioDecodeError);
    expect(error.code).toBe("AUDIO_DECODE_REJECTED");
    expect(error.details).toContain("code: AUDIO_DECODE_REJECTED");
    for (const text of [error.message, error.details ?? ""]) {
      expect(text).not.toContain("geheim");
      expect(text).not.toContain("meeting");
    }
  });
});
