import { describe, expect, it, vi } from "vitest";
import { collectAudioDecodeDiagnostics } from "./audioDiagnostics";
import {
  collect,
  fakeInput,
  fakeTrack,
  mp4Head,
  open,
  sampleReader,
} from "./fileRangeReader.harness";
import type { DecodedSampleLike } from "./pcmRangeSource";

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
});

describe("openFileRangeSource: reading ranges", () => {
  const file = new Blob([mp4Head(64) as unknown as BlobPart]);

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
});

describe("openFileRangeSource: reading ranges", () => {
  const file = new Blob([mp4Head(64) as unknown as BlobPart]);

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
});

describe("openFileRangeSource: reading ranges", () => {
  const file = new Blob([mp4Head(64) as unknown as BlobPart]);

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
});

describe("openFileRangeSource: reading ranges", () => {
  const file = new Blob([mp4Head(64) as unknown as BlobPart]);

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
