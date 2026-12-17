/**
 * Tests for the per-range transcription step (plan 011, U3). Every I/O
 * boundary is a plain in-memory fake — no DOM, no worker/Comlink, no GPU.
 *
 * The characterization anchor for this unit is the LAST test in the file: a
 * single-range run must produce exactly what the whole-file path produced, or
 * the ranging changed something it had no business changing.
 */
import { describe, expect, it, vi } from "vitest";
import type { PcmRange } from "../audio/pcmRangeSource";
import type { TranscriptSegment } from "../worker/model/transcriptionEngine";
import { createRangeTranscriber, type ImportPipelineCoordinator } from "./importPipeline";
import { DEFAULT_SAMPLE_RATE } from "./liveBlockDriver";
import type { FinalSegment } from "./recordingCoordinator";

const RATE = DEFAULT_SAMPLE_RATE;

/** A range of `seconds` at 16 kHz, starting at `startMs` on the recording's clock. */
function range(index: number, startMs: number, seconds: number): PcmRange {
  return {
    index,
    startMs,
    endMs: startMs + seconds * 1000,
    pcm: new Float32Array(Math.round(seconds * RATE)),
  };
}

function recordingCoordinator() {
  const written: FinalSegment[] = [];
  const coordinator: Pick<ImportPipelineCoordinator, "handleFinal"> = {
    handleFinal: vi.fn(async (segment: FinalSegment) => {
      written.push(segment);
    }),
  };
  return { coordinator, written };
}

describe("createRangeTranscriber: global timestamps", () => {
  it("offsets a range’s window-local segments by that range’s start", async () => {
    const { coordinator, written } = recordingCoordinator();
    // The engine always returns timestamps local to the buffer it was handed.
    const transcribeFile = vi.fn(
      async (): Promise<TranscriptSegment[]> => [
        { text: "a", startMs: 0, endMs: 1000 },
        { text: "b", startMs: 1000, endMs: 2000 },
      ],
    );
    const transcriber = createRangeTranscriber({ transcribeFile, coordinator, overlapMs: 0 });

    await transcriber.transcribeRange(range(0, 0, 10));
    await transcriber.transcribeRange(range(1, 10_000, 10));
    await transcriber.transcribeRange(range(2, 20_000, 10));

    expect(written.map((s) => [s.text, s.startMs, s.endMs])).toEqual([
      ["a", 0, 1000],
      ["b", 1000, 2000],
      ["a", 10_000, 11_000],
      ["b", 11_000, 12_000],
      ["a", 20_000, 21_000],
      ["b", 21_000, 22_000],
    ]);
  });

  it("routes every segment to both onSegment and handleFinal, in time order, across boundaries", async () => {
    const { coordinator, written } = recordingCoordinator();
    const seen: FinalSegment[] = [];
    const transcribeFile = vi.fn(
      async (): Promise<TranscriptSegment[]> => [{ text: "x", startMs: 100, endMs: 900 }],
    );
    const transcriber = createRangeTranscriber({
      transcribeFile,
      coordinator,
      overlapMs: 0,
      onSegment: (segment) => seen.push(segment),
    });

    for (let i = 0; i < 4; i++) await transcriber.transcribeRange(range(i, i * 10_000, 10));

    expect(seen).toEqual(written);
    expect(written.map((s) => s.startMs)).toEqual([100, 10_100, 20_100, 30_100]);
    for (let i = 1; i < written.length; i++) {
      expect(written[i].startMs).toBeGreaterThan(written[i - 1].startMs);
    }
  });
});

describe("createRangeTranscriber: seam handling", () => {
  it("carries the previous range’s tail as lead-in, so a boundary sentence is heard whole", async () => {
    const { coordinator } = recordingCoordinator();
    const buffers: number[] = [];
    const transcribeFile = vi.fn(async (pcm: Float32Array): Promise<TranscriptSegment[]> => {
      buffers.push(pcm.length);
      return [];
    });
    const transcriber = createRangeTranscriber({ transcribeFile, coordinator, overlapMs: 2000 });

    await transcriber.transcribeRange(range(0, 0, 10));
    await transcriber.transcribeRange(range(1, 10_000, 10));

    // First range has nothing before it; the second carries 2 s of lead-in.
    expect(buffers).toEqual([10 * RATE, 12 * RATE]);
  });

  it("emits a sentence duplicated in the overlap region once, at its midpoint-correct position", async () => {
    const { coordinator, written } = recordingCoordinator();
    // Range 0 ends with "boundary" at 9–10 s. Range 1 is transcribed with a 2 s
    // lead-in, so it hears the SAME sentence again — at 1–2 s of its buffer,
    // i.e. 9–10 s global.
    const perCall: TranscriptSegment[][] = [
      [
        { text: "earlier", startMs: 0, endMs: 8000 },
        { text: "boundary", startMs: 9000, endMs: 10_000 },
      ],
      [
        { text: "boundary", startMs: 1000, endMs: 2000 },
        { text: "later", startMs: 2000, endMs: 5000 },
      ],
    ];
    let call = 0;
    const transcribeFile = vi.fn(async (): Promise<TranscriptSegment[]> => perCall[call++]);
    const transcriber = createRangeTranscriber({ transcribeFile, coordinator, overlapMs: 2000 });

    await transcriber.transcribeRange(range(0, 0, 10));
    await transcriber.transcribeRange(range(1, 10_000, 10));

    expect(written.map((s) => s.text)).toEqual(["earlier", "boundary", "later"]);
    // Emitted once, from the range that heard it first, at its true position.
    expect(written[1]).toEqual({ text: "boundary", startMs: 9000, endMs: 10_000 });
    // And "later" carries the lead-in-corrected global time: 2 s into a buffer
    // that began 2 s before the range → 10 s.
    expect(written[2]).toEqual({ text: "later", startMs: 10_000, endMs: 13_000 });
  });
});

describe("createRangeTranscriber: seam handling", () => {
  it("recovers a sentence the first range cut off entirely", async () => {
    const { coordinator, written } = recordingCoordinator();
    // Range 0 drops the trailing half-sentence (too little context). Range 1's
    // lead-in contains it whole, and nothing has committed past it — so it is
    // emitted, at its real global position.
    const perCall: TranscriptSegment[][] = [
      [{ text: "complete", startMs: 0, endMs: 8000 }],
      [{ text: "the lost half", startMs: 500, endMs: 2500 }],
    ];
    let call = 0;
    const transcribeFile = vi.fn(async (): Promise<TranscriptSegment[]> => perCall[call++]);
    const transcriber = createRangeTranscriber({ transcribeFile, coordinator, overlapMs: 2000 });

    await transcriber.transcribeRange(range(0, 0, 10));
    await transcriber.transcribeRange(range(1, 10_000, 10));

    expect(written.map((s) => s.text)).toEqual(["complete", "the lost half"]);
    expect(written[1].startMs).toBe(8500);
  });

  /**
   * The production `transcribeFile` is `Comlink.transfer(pcm, [pcm.buffer])` —
   * it takes ownership, so the buffer it was handed is detached the moment it
   * returns. With no lead-in, that buffer IS the range's own PCM, so reading
   * the overlap tail afterwards would read a detached array and hand the next
   * range a silently empty lead-in. This fake transfers for real.
   */
  it("still carries a lead-in when the engine takes ownership of the buffer it was handed", async () => {
    const { coordinator } = recordingCoordinator();
    const buffers: number[] = [];
    const transcribeFile = vi.fn(async (pcm: Float32Array): Promise<TranscriptSegment[]> => {
      buffers.push(pcm.length);
      // What Comlink does to a transferred buffer.
      structuredClone(pcm.buffer, { transfer: [pcm.buffer] });
      return [];
    });
    const transcriber = createRangeTranscriber({ transcribeFile, coordinator, overlapMs: 2000 });

    await transcriber.transcribeRange(range(0, 0, 10));
    await transcriber.transcribeRange(range(1, 10_000, 10));
    await transcriber.transcribeRange(range(2, 20_000, 10));

    expect(buffers).toEqual([10 * RATE, 12 * RATE, 12 * RATE]);
  });
});

describe("createRangeTranscriber: seam handling", () => {
  it("drops the lead-in across a gap, so unrelated audio is never spliced together", async () => {
    const { coordinator } = recordingCoordinator();
    const buffers: number[] = [];
    const transcribeFile = vi.fn(async (pcm: Float32Array): Promise<TranscriptSegment[]> => {
      buffers.push(pcm.length);
      return [];
    });
    const transcriber = createRangeTranscriber({ transcribeFile, coordinator, overlapMs: 2000 });

    await transcriber.transcribeRange(range(0, 0, 10));
    await transcriber.transcribeRange({
      index: 1,
      startMs: 10_000,
      endMs: 20_000,
      pcm: new Float32Array(0),
    });
    await transcriber.transcribeRange(range(2, 20_000, 10));

    // The empty range is skipped entirely, and range 2 gets no lead-in from
    // range 0 — the two are not adjacent.
    expect(buffers).toEqual([10 * RATE, 10 * RATE]);
    expect(transcribeFile).toHaveBeenCalledTimes(2);
  });

  it("keeps the range grid untouched — the lead-in never shifts what the next range starts at", async () => {
    const { coordinator, written } = recordingCoordinator();
    // Two distinct calls, not one constant return: range 0's own 10 s buffer
    // must NOT see a segment shaped like the boundary-reaching one below (it
    // would otherwise get withheld by Block C's defer window and shift
    // `written`'s indices out from under this test, which is about offset
    // arithmetic, not deferral).
    const transcribeFile = vi.fn(async (): Promise<TranscriptSegment[]> => []);
    transcribeFile.mockResolvedValueOnce([{ text: "noise", startMs: 0, endMs: 100 }]);
    transcribeFile.mockResolvedValueOnce([{ text: "end", startMs: 11_000, endMs: 11_500 }]);
    const transcriber = createRangeTranscriber({ transcribeFile, coordinator, overlapMs: 2000 });

    await transcriber.transcribeRange(range(0, 0, 10));
    await transcriber.transcribeRange(range(1, 10_000, 10));

    // Range 1's buffer starts 2 s early, so a segment 11 s into that buffer is
    // at 19 s global — not 21 s. The range itself still starts at 10 s.
    expect(written[1]).toEqual({ text: "end", startMs: 19_000, endMs: 19_500 });
  });
});

/**
 * Block C (plan 011): a sentence truncated by a range's own buffer end used
 * to be emitted immediately and then emitted AGAIN, whole, once the next
 * range's lead-in let the engine hear it properly — the midpoint dedup is
 * one-sided and cannot undo an already-emitted segment (`rangeWindowing.ts`'s
 * header). `commitSegments`'s defer window withholds such a segment instead;
 * these tests are the ranged-transcriber half of that fix.
 */
describe("createRangeTranscriber: Block C — withheld boundary segments", () => {
  it("C1: emits a sentence straddling a range cut exactly once, in its complete form — the core regression", async () => {
    const { coordinator, written } = recordingCoordinator();
    // Range 0's buffer ends exactly at 10 s (no lead-in — it is the first
    // range), and the engine reports a sentence reaching all the way to
    // that cut: the shape Whisper produces when a sentence spoken across the
    // boundary got no trailing context in this buffer.
    const perCall: TranscriptSegment[][] = [
      [{ text: "boundary sentence", startMs: 9000, endMs: 10_000 }],
      // Range 1 hears the SAME sentence again, this time with 2 s of
      // lead-in giving it the trailing context to transcribe it whole.
      [{ text: "boundary sentence", startMs: 1000, endMs: 3000 }],
    ];
    let call = 0;
    const transcribeFile = vi.fn(async (): Promise<TranscriptSegment[]> => perCall[call++]);
    const transcriber = createRangeTranscriber({ transcribeFile, coordinator, overlapMs: 2000 });

    await transcriber.transcribeRange(range(0, 0, 10));
    await transcriber.transcribeRange(range(1, 10_000, 10));
    await transcriber.flush();

    // Exactly once, and in the COMPLETE form — not range 0's truncated one,
    // which was withheld and then discarded once range 1 heard it whole.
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
    // Range 1's nominal start is 10_000 ms, but here it lands at 9999.7 ms —
    // exactly the kind of sub-millisecond drift a range whose decoded PCM
    // falls a fraction short of its nominal length produces (see this file's
    // `CONTIGUOUS_TOLERANCE_MS` comment). Exact equality would have silently
    // dropped the lead-in; the tolerance must still grant it.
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

  /**
   * B1. `RecordingCoordinator.handleFinal` can reject for a single refused
   * write (e.g. an IndexedDB `QuotaExceededError`) even though its own write
   * chain stays non-rejecting internally — see `recordingCoordinator.ts`'s
   * `handleFinal`. That rejection is already reported through
   * `onPersistenceFailure`; a range in the middle of a multi-hour import must
   * not end the whole run over it, the way the live path already tolerates
   * the same rejection (`App.tsx`'s `handleFinal(...).catch(() => {})`).
   */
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

/**
 * The characterization anchor: with one range covering the whole recording,
 * the ranged path is the whole-file path. If this ever diverges, the ranging
 * changed transcription output, which it must not.
 *
 * `flush()` is called here after the one range, same as every real caller
 * (`postHocRun.ts` calls it once after the range loop): the last segment,
 * 'again', reaches this buffer's own end with nothing after it to confirm it
 * whole, so Block C withholds it from `transcribeRange` itself and only
 * `flush()` — standing in for "the run is over, nobody will ever re-hear
 * this" — releases it. Without that call this anchor would now diverge from
 * the whole-file path by exactly one trailing segment, which is the
 * regression Block C exists to prevent, not one it should reintroduce here.
 */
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
