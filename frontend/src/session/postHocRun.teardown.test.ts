import { describe, expect, it, vi } from "vitest";
import { type PcmRange, PcmRangeReadError, type PcmRangeSource } from "../audio/pcmRangeSource";
import type { TranscriptSegment } from "../worker/model/transcriptionEngine";
import { postHocRun } from "./postHocRun";
import { deps, type Event, FILE, fakeCoordinator, fakeSource, RATE } from "./postHocRun.harness";
import type { FinalSegment } from "./recordingCoordinator";

/**
 * B1. `RecordingCoordinator.handleFinal` keeps its internal write chain
 * non-rejecting, but still hands the CALLER a promise that rejects for the
 * write that failed (e.g. an IndexedDB `QuotaExceededError` on a
 * multi-hour transcript) — see `recordingCoordinator.ts`'s `handleFinal`. The
 * live path already swallows that same rejection
 * (`coordinatorRef.current?.handleFinal(segment).catch(() => {})` in
 * `App.tsx`); both post-hoc write sites (`importPipeline.ts`'s per-segment
 * write and this file's failed-range marker) must do the same, or a single
 * refused write would abort a multi-hour import wherever it happened to land.
 */
describe("postHocRun: a refused write does not end the run", () => {
  it("keeps transcribing every remaining range when handleFinal rejects for one segment", async () => {
    const events: Event[] = [];
    const { source } = fakeSource(events, 3);
    const coordinator = fakeCoordinator(events);
    const boom = new Error("QuotaExceededError");
    let calls = 0;
    coordinator.handleFinal = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw boom;
    });
    const transcribeFile = vi.fn(
      async (): Promise<TranscriptSegment[]> => [{ text: "said", startMs: 0, endMs: 1000 }],
    );

    const result = await postHocRun(FILE, {
      ...deps(events, source, coordinator, { transcribeFile }),
    });

    // The rejected write did not stop the run: every range was still
    // transcribed and handed to the coordinator.
    expect(transcribeFile).toHaveBeenCalledTimes(3);
    expect(coordinator.handleFinal).toHaveBeenCalledTimes(3);
    expect(result.rangeCount).toBe(3);
  });

  it("keeps going past a refused write for a failed-range gap marker", async () => {
    const events: Event[] = [];
    const coordinator = fakeCoordinator(events);
    const boom = new Error("QuotaExceededError");
    coordinator.handleFinal = vi.fn(async (segment: FinalSegment) => {
      if (segment.text.includes("nicht gelesen werden")) throw boom;
    });
    const source: PcmRangeSource = {
      durationMs: 30_000,
      rangeCount: 3,
      async *ranges(): AsyncGenerator<PcmRange, void, undefined> {
        yield { index: 0, startMs: 0, endMs: 10_000, pcm: new Float32Array(10 * RATE) };
        yield {
          index: 1,
          startMs: 10_000,
          endMs: 20_000,
          pcm: new Float32Array(0),
          error: new PcmRangeReadError(1, 10, 20, new Error("disk read failed")),
        };
        yield { index: 2, startMs: 20_000, endMs: 30_000, pcm: new Float32Array(10 * RATE) };
      },
      dispose: vi.fn(async () => {}),
    };
    const transcribeFile = vi.fn(async (): Promise<TranscriptSegment[]> => []);

    const result = await postHocRun(FILE, {
      openSource: vi.fn(async () => source),
      transcription: { coordinator, transcribeFile },
    });

    // Range 2, after the failed range 1, was still transcribed.
    expect(transcribeFile).toHaveBeenCalledTimes(2);
    expect(result.failedRanges).toBe(1);
  });
});

describe("postHocRun: progress", () => {
  it("sweeps 0..1 across the ranges, monotonically, ending at 1 exactly once", async () => {
    const events: Event[] = [];
    const { source } = fakeSource(events, 4);
    const coordinator = fakeCoordinator(events);
    const seen: number[] = [];

    await postHocRun(FILE, {
      ...deps(events, source, coordinator, {
        transcribeFile: async (
          _pcm: Float32Array,
          opts?: { onProgress?: (fraction: number) => void },
        ): Promise<TranscriptSegment[]> => {
          opts?.onProgress?.(0.5);
          opts?.onProgress?.(1);
          return [];
        },
      }),
      onPhase: () => {},
      onProgress: (f: number) => seen.push(f),
    });

    const transcribing = seen.slice(seen.lastIndexOf(0));
    for (let i = 1; i < transcribing.length; i++) {
      expect(transcribing[i]).toBeGreaterThanOrEqual(transcribing[i - 1]);
    }
    expect(transcribing[transcribing.length - 1]).toBe(1);
    expect(transcribing.filter((f) => f === 1)).toHaveLength(1);
  });

  it("reports the duration scan while the file is being opened", async () => {
    const events: Event[] = [];
    const { source } = fakeSource(events, 1);
    const coordinator = fakeCoordinator(events);
    const seen: number[] = [];

    await postHocRun(FILE, {
      ...deps(events, source, coordinator, {
        openSource: async (_blob: Blob, hooks: { onScanProgress: (f: number) => void }) => {
          events.push("open");
          hooks.onScanProgress(0.25);
          hooks.onScanProgress(0.75);
          return source;
        },
      }),
      onProgress: (f: number) => seen.push(f),
    });

    // 0, the two scan reports, then the transcription sweep restarts at 0.
    expect(seen.slice(0, 4)).toEqual([0, 0.25, 0.75, 0]);
  });
});

describe("postHocRun: teardown survives every failure", () => {
  it("stops the coordinator and disposes the reader when a range dies mid-run", async () => {
    const events: Event[] = [];
    const { source } = fakeSource(events, 5, { failAt: 3 });
    const coordinator = fakeCoordinator(events);

    await expect(postHocRun(FILE, deps(events, source, coordinator))).rejects.toThrow("range 3");

    expect(coordinator.stop).toHaveBeenCalledTimes(1);
    expect(source.dispose).toHaveBeenCalledTimes(1);
    expect(events.slice(-2)).toEqual(["coordinator:stop", "dispose"]);
  });

  it("never opens the coordinator when the file cannot be opened, but still stops it once", async () => {
    const events: Event[] = [];
    const { source } = fakeSource(events, 1);
    const coordinator = fakeCoordinator(events);
    const openError = new Error("AUDIO_DECODE_REJECTED: ac-3");

    await expect(
      postHocRun(FILE, {
        ...deps(events, source, coordinator),
        openSource: async () => {
          throw openError;
        },
      }),
    ).rejects.toBe(openError);

    expect(coordinator.start).not.toHaveBeenCalled();
    // Idempotent-safe on an inactive coordinator — see `postHocRun.ts`'s header.
    expect(coordinator.stop).toHaveBeenCalledTimes(1);
    expect(source.dispose).not.toHaveBeenCalled();
  });

  it("disposes the reader even when stopping the coordinator throws", async () => {
    const events: Event[] = [];
    const { source } = fakeSource(events, 2);
    const stopError = new Error("sink close failed");
    const coordinator = fakeCoordinator(events);
    coordinator.stop = vi.fn(async () => {
      throw stopError;
    });

    await expect(postHocRun(FILE, deps(events, source, coordinator))).rejects.toBe(stopError);

    expect(source.dispose).toHaveBeenCalledTimes(1);
  });
});

describe("postHocRun: teardown survives every failure", () => {
  it("rejects with the coordinator.start() failure and never transcribes", async () => {
    const events: Event[] = [];
    const { source, pulls } = fakeSource(events, 3);
    const startError = new Error("folder picker cancelled");
    const coordinator = fakeCoordinator(events, { failStart: startError });
    const runDeps = deps(events, source, coordinator);

    await expect(postHocRun(FILE, runDeps)).rejects.toBe(startError);

    expect(pulls).toEqual([]);
    expect(runDeps.transcribeFile).not.toHaveBeenCalled();
    expect(source.dispose).toHaveBeenCalledTimes(1);
  });
  it("keeps only the first failed range's details when several ranges fail", async () => {
    const coordinator = fakeCoordinator([]);
    const failure = (index: number, details?: string) => {
      const error = new PcmRangeReadError(index, index * 10, index * 10 + 10, new Error("x"));
      error.details = details;
      return error;
    };
    const source: PcmRangeSource = {
      durationMs: 30_000,
      rangeCount: 3,
      async *ranges(): AsyncGenerator<PcmRange, void, undefined> {
        yield {
          index: 0,
          startMs: 0,
          endMs: 10_000,
          pcm: new Float32Array(0),
          error: failure(0, "report of range 0"),
        };
        yield {
          index: 1,
          startMs: 10_000,
          endMs: 20_000,
          pcm: new Float32Array(0),
          error: failure(1, "report of range 1"),
        };
        yield {
          index: 2,
          startMs: 20_000,
          endMs: 30_000,
          pcm: new Float32Array(0),
          error: failure(2),
        };
      },
      dispose: vi.fn(async () => {}),
    };

    const result = await postHocRun(FILE, {
      openSource: vi.fn(async () => source),
      transcription: {
        coordinator,
        transcribeFile: vi.fn(async (): Promise<TranscriptSegment[]> => []),
      },
    });

    expect(result.failedRanges).toBe(3);
    expect(result.firstFailureDetails).toBe("report of range 0");
  });
});

describe("postHocRun: teardown survives every failure", () => {
  it("leaves firstFailureDetails out when the failed range carries no diagnostics", async () => {
    const coordinator = fakeCoordinator([]);
    const source: PcmRangeSource = {
      durationMs: 10_000,
      rangeCount: 1,
      async *ranges(): AsyncGenerator<PcmRange, void, undefined> {
        yield {
          index: 0,
          startMs: 0,
          endMs: 10_000,
          pcm: new Float32Array(0),
          error: new PcmRangeReadError(0, 0, 10, new Error("x")),
        };
      },
      dispose: vi.fn(async () => {}),
    };

    const result = await postHocRun(FILE, {
      openSource: vi.fn(async () => source),
      transcription: {
        coordinator,
        transcribeFile: vi.fn(async (): Promise<TranscriptSegment[]> => []),
      },
    });

    expect(result).not.toHaveProperty("firstFailureDetails");
  });
});
