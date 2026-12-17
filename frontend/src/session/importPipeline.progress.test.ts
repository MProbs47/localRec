import { describe, expect, it, vi } from "vitest";
import type { TranscriptSegment } from "../worker/model/transcriptionEngine";
import { createRangeTranscriber, type ImportPipelineCoordinator } from "./importPipeline";
import { RATE, range, recordingCoordinator } from "./importPipeline.harness";
import type { FinalSegment } from "./recordingCoordinator";

// Block C (plan 011): a sentence truncated by a range's buffer end was emitted twice; the defer window
// withholds it instead. These tests are the ranged-transcriber half of that fix.
describe("createRangeTranscriber: Block C — withheld boundary segments", () => {
  it("C1: emits a sentence straddling a range cut exactly once, in its complete form — the core regression", async () => {
    const { coordinator, written } = recordingCoordinator();
    // Range 0's buffer ends at 10 s and the sentence reaches that cut.
    const perCall: TranscriptSegment[][] = [
      [{ text: "boundary sentence", startMs: 9000, endMs: 10_000 }],
      [{ text: "boundary sentence", startMs: 1000, endMs: 3000 }],
    ];
    let call = 0;
    const transcribeFile = vi.fn(async (): Promise<TranscriptSegment[]> => perCall[call++]);
    const transcriber = createRangeTranscriber({ transcribeFile, coordinator, overlapMs: 2000 });

    await transcriber.transcribeRange(range(0, 0, 10));
    await transcriber.transcribeRange(range(1, 10_000, 10));
    await transcriber.flush();

    // Exactly once, in the complete form.
    expect(written).toEqual([{ text: "boundary sentence", startMs: 9000, endMs: 11_000 }]);
  });

  it("flush() emits a segment withheld by the last range, once nothing else is left to confirm it whole", async () => {
    const { coordinator, written } = recordingCoordinator();
    const transcribeFile = vi.fn(
      async (): Promise<TranscriptSegment[]> => [
        { text: "trailing", startMs: 9000, endMs: 10_000 },
      ],
    );
    const transcriber = createRangeTranscriber({ transcribeFile, coordinator, overlapMs: 2000 });

    await transcriber.transcribeRange(range(0, 0, 10));
    expect(written).toEqual([]); // withheld — there is no next range yet to resolve it against

    await transcriber.flush();
    expect(written).toEqual([{ text: "trailing", startMs: 9000, endMs: 10_000 }]);
  });
});

describe("createRangeTranscriber: Block C — withheld boundary segments", () => {
  it("flushes a withheld segment before a non-contiguous range, instead of losing or duplicating it", async () => {
    const { coordinator, written } = recordingCoordinator();
    const perCall: TranscriptSegment[][] = [
      [{ text: "trailing", startMs: 9000, endMs: 10_000 }],
      [{ text: "after the gap", startMs: 0, endMs: 500 }],
    ];
    let call = 0;
    const transcribeFile = vi.fn(async (): Promise<TranscriptSegment[]> => perCall[call++]);
    const transcriber = createRangeTranscriber({ transcribeFile, coordinator, overlapMs: 2000 });

    await transcriber.transcribeRange(range(0, 0, 10));
    // Range 1 does NOT pick up where range 0's tail left off (a genuine gap,
    // or any other non-contiguous jump) — nobody is about to re-hear range
    // 0's trailing audio, so the withheld segment must surface now, still
    // ahead of range 1's own segments in time order.
    await transcriber.transcribeRange(range(1, 15_000, 10));

    expect(written.map((s) => s.text)).toEqual(["trailing", "after the gap"]);
    expect(written[0]).toEqual({ text: "trailing", startMs: 9000, endMs: 10_000 });
  });

  it("flushes a withheld segment when the next range is empty, same as a genuine gap", async () => {
    const { coordinator, written } = recordingCoordinator();
    const transcribeFile = vi.fn(
      async (): Promise<TranscriptSegment[]> => [
        { text: "trailing", startMs: 9000, endMs: 10_000 },
      ],
    );
    const transcriber = createRangeTranscriber({ transcribeFile, coordinator, overlapMs: 2000 });

    await transcriber.transcribeRange(range(0, 0, 10));
    await transcriber.transcribeRange({
      index: 1,
      startMs: 10_000,
      endMs: 20_000,
      pcm: new Float32Array(0),
    });

    expect(written).toEqual([{ text: "trailing", startMs: 9000, endMs: 10_000 }]);
  });
});

describe("createRangeTranscriber: Block C — withheld boundary segments", () => {
  it("C2: still grants the lead-in when the next range's startMs is a fraction of a ms off the previous tail's end", async () => {
    const { coordinator } = recordingCoordinator();
    const buffers: number[] = [];
    const transcribeFile = vi.fn(async (pcm: Float32Array): Promise<TranscriptSegment[]> => {
      buffers.push(pcm.length);
      return [];
    });
    const transcriber = createRangeTranscriber({ transcribeFile, coordinator, overlapMs: 2000 });

    await transcriber.transcribeRange(range(0, 0, 10));
    // Sub-millisecond drift (9999.7 ms); exact equality would silently drop the lead-in.
    await transcriber.transcribeRange({ ...range(1, 10_000, 10), startMs: 9999.7 });

    expect(buffers).toEqual([10 * RATE, 12 * RATE]);
  });
});

describe("createRangeTranscriber: progress and abort", () => {
  it("forwards the engine’s per-range progress to the caller", async () => {
    const { coordinator } = recordingCoordinator();
    const transcribeFile = vi.fn(
      async (_pcm: Float32Array, opts?: { onProgress?: (fraction: number) => void }) => {
        opts?.onProgress?.(0.5);
        opts?.onProgress?.(1);
        return [] as TranscriptSegment[];
      },
    );
    const seen: number[] = [];
    const transcriber = createRangeTranscriber({ transcribeFile, coordinator });

    await transcriber.transcribeRange(range(0, 0, 10), (f) => seen.push(f));
    expect(seen).toEqual([0.5, 1]);
  });

  it("reports an empty range as complete without calling the engine", async () => {
    const { coordinator } = recordingCoordinator();
    const transcribeFile = vi.fn(async () => [] as TranscriptSegment[]);
    const seen: number[] = [];
    const transcriber = createRangeTranscriber({ transcribeFile, coordinator });

    await transcriber.transcribeRange(
      { index: 0, startMs: 0, endMs: 10_000, pcm: new Float32Array(0) },
      (f) => seen.push(f),
    );

    expect(transcribeFile).not.toHaveBeenCalled();
    expect(seen).toEqual([1]);
  });

  it("hands the abort signal to every range, not just the first", async () => {
    const { coordinator } = recordingCoordinator();
    const signal = new AbortController().signal;
    const seen: (AbortSignal | undefined)[] = [];
    const transcribeFile = vi.fn(async (_pcm: Float32Array, opts?: { signal?: AbortSignal }) => {
      seen.push(opts?.signal);
      return [] as TranscriptSegment[];
    });
    const transcriber = createRangeTranscriber({ transcribeFile, coordinator, signal });

    await transcriber.transcribeRange(range(0, 0, 10));
    await transcriber.transcribeRange(range(1, 10_000, 10));

    expect(seen).toEqual([signal, signal]);
  });
});

describe("createRangeTranscriber: progress and abort", () => {
  it("propagates an engine failure rather than silently shortening the transcript", async () => {
    const { coordinator, written } = recordingCoordinator();
    const boom = new Error("transcription exploded");
    const transcribeFile = vi.fn(async () => {
      throw boom;
    });
    const transcriber = createRangeTranscriber({ transcribeFile, coordinator });

    await expect(transcriber.transcribeRange(range(0, 0, 10))).rejects.toBe(boom);
    expect(written).toEqual([]);
  });

  // B1: a single refused write (already reported via `onPersistenceFailure`) must not end a multi-hour import.
  it("does not propagate a refused write, and keeps transcribing later ranges", async () => {
    const boom = new Error("QuotaExceededError");
    const handleFinal = vi.fn(async () => {
      throw boom;
    });
    const coordinator: Pick<ImportPipelineCoordinator, "handleFinal"> = { handleFinal };
    const transcribeFile = vi.fn(
      async (): Promise<TranscriptSegment[]> => [{ text: "x", startMs: 0, endMs: 1000 }],
    );
    const transcriber = createRangeTranscriber({ transcribeFile, coordinator, overlapMs: 0 });

    await expect(transcriber.transcribeRange(range(0, 0, 10))).resolves.toBeUndefined();
    await expect(transcriber.transcribeRange(range(1, 10_000, 10))).resolves.toBeUndefined();

    // The refused write on range 0 did not stop range 1 from being
    // transcribed and handed to the coordinator too.
    expect(transcribeFile).toHaveBeenCalledTimes(2);
    expect(handleFinal).toHaveBeenCalledTimes(2);
  });
});

// The characterization anchor: a single range covering the whole recording must equal the whole-file path.
// `flush()` runs after the range, as in every real caller, to release the segment Block C withholds.
describe("createRangeTranscriber: a single-range run is the whole-file run", () => {
  const WHOLE_FILE_SEGMENTS: TranscriptSegment[] = [
    { text: "hello", startMs: 0, endMs: 1200 },
    { text: "world", startMs: 1200, endMs: 2400 },
    { text: "again", startMs: 2400, endMs: 3600 },
  ];

  it("emits exactly the segments the whole-file call returned, untouched, once flushed", async () => {
    const { coordinator, written } = recordingCoordinator();
    const seen: FinalSegment[] = [];
    let handed: Float32Array | undefined;
    const pcm = new Float32Array(Math.round(3.6 * RATE));
    const transcribeFile = vi.fn(async (buffer: Float32Array) => {
      handed = buffer;
      return WHOLE_FILE_SEGMENTS;
    });
    const transcriber = createRangeTranscriber({
      transcribeFile,
      coordinator,
      onSegment: (segment) => seen.push(segment),
    });

    await transcriber.transcribeRange({ index: 0, startMs: 0, endMs: 10_000, pcm });
    await transcriber.flush();

    expect(transcribeFile).toHaveBeenCalledTimes(1);
    expect(handed).toBe(pcm); // no lead-in, no copy — the range's own buffer
    expect(seen).toEqual(WHOLE_FILE_SEGMENTS);
    expect(written).toEqual(WHOLE_FILE_SEGMENTS);
  });
});
