import { describe, expect, it, vi } from "vitest";
import { AudioDecodeError } from "../diarization/audioDecode";
import { collectAudioDecodeDiagnostics } from "../diarization/audioDiagnostics";
import {
  type AudioTrackLike,
  createScanProgressListener,
  DIAGNOSTIC_HEAD_BYTES,
  MAX_DURATION_SEC,
  type MediaInputLike,
  type OpenFileRangeSourceOptions,
  openFileRangeSource,
  sniffContainerHead,
} from "./fileRangeReader";
import { type DecodedSampleLike, type PcmRange, TARGET_SAMPLE_RATE } from "./pcmRangeSource";

/** An mp4 head: `....ftypisom`, enough for the sniffer to name the container. */
function mp4Head(totalBytes: number): Uint8Array {
  const bytes = new Uint8Array(totalBytes);
  bytes.set([0, 0, 0, 0x18], 0);
  bytes.set(
    [..."ftypisom"].map((c) => c.charCodeAt(0)),
    4,
  );
  return bytes;
}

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

function fakeTrack(overrides: Partial<AudioTrackLike> = {}): AudioTrackLike {
  return {
    codec: "aac",
    computeDuration: async () => 30,
    canDecode: async () => true,
    getCodecParameterString: async () => "mp4a.40.2",
    ...overrides,
  };
}

function fakeInput(track: AudioTrackLike | null, overrides: Partial<MediaInputLike> = {}) {
  const disposed = { count: 0 };
  const input: MediaInputLike = {
    getPrimaryAudioTrack: async () => track,
    dispose: async () => {
      disposed.count += 1;
    },
    ...overrides,
  };
  return { input, disposed };
}

/** Packets covering `[0, durationSec)` at 16 kHz, so `resampleLinear` is a passthrough. */
function sampleReader(durationSec: number, frameValue: (globalFrame: number) => number = (g) => g) {
  const closed = { count: 0 };
  const totalFrames = Math.round(durationSec * TARGET_SAMPLE_RATE);
  const read = async function* (
    startSec: number,
    endSec: number,
  ): AsyncIterable<DecodedSampleLike> {
    const packetFrames = 1024;
    for (let at = 0; at < totalFrames; at += packetFrames) {
      const frames = Math.min(packetFrames, totalFrames - at);
      if (at + frames <= startSec * TARGET_SAMPLE_RATE) continue;
      if (at >= endSec * TARGET_SAMPLE_RATE) break;
      yield {
        timestamp: at / TARGET_SAMPLE_RATE,
        sampleRate: TARGET_SAMPLE_RATE,
        numberOfFrames: frames,
        numberOfChannels: 1,
        allocationSize: () => frames * 4,
        copyTo(destination) {
          for (let i = 0; i < frames; i++) destination[i] = frameValue(at + i);
        },
        close() {
          closed.count += 1;
        },
      };
    }
  };
  return { read, closed };
}

async function open(file: Blob, options: OpenFileRangeSourceOptions) {
  return openFileRangeSource(file, options);
}

async function collect(source: AsyncIterable<PcmRange>): Promise<PcmRange[]> {
  const out: PcmRange[] = [];
  for await (const range of source) out.push(range);
  return out;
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

describe("openFileRangeSource: reading ranges", () => {
  const file = new Blob([mp4Head(64) as unknown as BlobPart]);

  it("yields the recording as consecutive ranges through one code path", async () => {
    const { input } = fakeInput(fakeTrack({ computeDuration: async () => 30 }));
    const { read, closed } = sampleReader(30);
    const source = await open(file, {
      openInput: () => input,
      createSampleReader: () => read,
      rangeLengthSec: 10,
    });

    expect(source.durationMs).toBe(30_000);
    expect(source.rangeCount).toBe(3);

    const ranges = await collect(source.ranges());
    expect(ranges.map((r) => r.startMs)).toEqual([0, 10_000, 20_000]);
    expect(ranges.map((r) => r.pcm.length)).toEqual([160_000, 160_000, 160_000]);
    expect(closed.count).toBeGreaterThan(10);
  });

  it("reads a webm/Opus recording through the identical path as an mp4 — no container branch", async () => {
    const runs = await Promise.all(
      [
        fakeTrack({
          codec: "opus",
          getCodecParameterString: async () => "opus",
          computeDuration: async () => 20,
        }),
        fakeTrack({
          codec: "aac",
          getCodecParameterString: async () => "mp4a.40.2",
          computeDuration: async () => 20,
        }),
      ].map(async (track) => {
        const { input } = fakeInput(track);
        const { read } = sampleReader(20);
        const source = await open(file, {
          openInput: () => input,
          createSampleReader: () => read,
          rangeLengthSec: 10,
        });
        return collect(source.ranges());
      }),
    );

    expect(runs[0].map((r) => [r.startMs, r.pcm.length])).toEqual(
      runs[1].map((r) => [r.startMs, r.pcm.length]),
    );
    expect(runs[0][1].pcm[0]).toBe(runs[1][1].pcm[0]);
  });

  it("rounds the range length to the segmentation window when sizing the run", async () => {
    const { input } = fakeInput(fakeTrack({ computeDuration: async () => 40 }));
    const { read } = sampleReader(40);
    const source = await open(file, {
      openInput: () => input,
      createSampleReader: () => read,
      rangeLengthSec: 12,
    });

    // 12 s asked for → 20 s used, so 40 s is 2 ranges.
    expect(source.rangeCount).toBe(2);
    expect((await collect(source.ranges())).map((r) => r.startMs)).toEqual([0, 20_000]);
  });

  it("reports progress reaching 1 exactly once, after the last range", async () => {
    const { input } = fakeInput(fakeTrack({ computeDuration: async () => 30 }));
    const { read } = sampleReader(30);
    const seen: number[] = [];
    const source = await open(file, {
      openInput: () => input,
      createSampleReader: () => read,
      rangeLengthSec: 10,
      onProgress: (f) => seen.push(f),
    });

    await collect(source.ranges());
    expect(seen).toEqual([1 / 3, 2 / 3, 1]);
  });

  it("reports scan progress while the duration is being established", async () => {
    let readListener: ((range: { start: number; end: number }) => void) | undefined;
    const { input } = fakeInput(fakeTrack(), {
      getSizeOrNull: async () => 1000,
      onRead: (listener) => {
        readListener = listener;
        return () => {};
      },
    });
    const seen: number[] = [];
    const { read } = sampleReader(30);

    await open(file, {
      openInput: () => input,
      createSampleReader: () => read,
      onScanProgress: (f) => seen.push(f),
    });

    readListener?.({ start: 0, end: 500 });
    expect(seen).toEqual([0.5]);
  });

  /**
   * R19, owner decision: a read failure inside one range no longer ends the
   * run. What this layer still owes is the pasteable diagnostic (R6) — and it
   * owes it ONCE, not once per remaining range: the report re-reads the file
   * head and re-sniffs the container, and a decoder that has given up produces
   * an identical report for every range that follows.
   */
  it("marks a failed range, keeps reading, and builds the diagnostic report only once", async () => {
    const { input } = fakeInput(fakeTrack({ computeDuration: async () => 30 }));
    const { read: healthy } = sampleReader(30);
    let call = -1;
    const read = async function* (startSec: number, endSec: number) {
      call += 1;
      if (call >= 1) throw new Error("disk read failed");
      yield* healthy(startSec, endSec);
    };
    const diagnose = vi.fn(async () => "the report");

    const source = await open(file, {
      openInput: () => input,
      createSampleReader: () => read,
      rangeLengthSec: 10,
      diagnose,
    });
    const ranges = await collect(source.ranges());

    // Every range still arrives; the two that failed name themselves.
    expect(ranges.map((r) => r.index)).toEqual([0, 1, 2]);
    expect(ranges[0].error).toBeUndefined();
    expect(ranges[1].error?.message).toContain("range 1");
    expect(ranges[2].error?.message).toContain("range 2");
    expect(diagnose).toHaveBeenCalledTimes(1);
  });

  it("carries the diagnostic report on the first failed range's error only", async () => {
    const { input } = fakeInput(fakeTrack({ computeDuration: async () => 30 }));
    const read = async function* (): AsyncIterable<DecodedSampleLike> {
      yield* [];
      throw new Error("disk read failed");
    };

    const source = await open(file, {
      openInput: () => input,
      createSampleReader: () => read,
      rangeLengthSec: 10,
      diagnose: async () => "the report",
    });
    const ranges = await collect(source.ranges());

    expect(ranges[0].error?.details).toBe("the report");
    expect(ranges[1].error?.details).toBeUndefined();
    expect(ranges[2].error?.details).toBeUndefined();
  });

  it("never puts the file name into the diagnostic report it carries", async () => {
    const named = new File([mp4Head(64) as unknown as BlobPart], "geheim-meeting.mp4", {
      type: "video/mp4",
    });
    const { input } = fakeInput(fakeTrack({ computeDuration: async () => 10 }));
    const read = async function* (): AsyncIterable<DecodedSampleLike> {
      yield* [];
      throw new Error("disk read failed");
    };

    const source = await open(named, {
      openInput: () => input,
      createSampleReader: () => read,
      rangeLengthSec: 10,
      diagnose: collectAudioDecodeDiagnostics,
    });
    const [range] = await collect(source.ranges());

    expect(range.error?.details).toContain("failed while reading range 0");
    expect(range.error?.details).not.toContain("geheim");
    expect(range.error?.details).not.toContain("meeting");
  });

  it("releases the reader when the caller disposes", async () => {
    const { input, disposed } = fakeInput(fakeTrack());
    const { read } = sampleReader(10);
    const source = await open(file, {
      openInput: () => input,
      createSampleReader: () => read,
      rangeLengthSec: 10,
    });

    await collect(source.ranges());
    expect(disposed.count).toBe(0);
    await source.dispose();
    expect(disposed.count).toBe(1);
  });
});
