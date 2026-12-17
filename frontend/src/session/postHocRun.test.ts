/**
 * Tests for the single range loop (plan 011, KTD13). Every boundary is a fake:
 * the range source, the engine, the coordinator. What is asserted here is the
 * loop's contract — one pass, one lifecycle, honest progress, and a teardown
 * that survives any failure.
 */
import { describe, expect, it, vi } from "vitest";
import { type PcmRange, PcmRangeReadError, type PcmRangeSource } from "../audio/pcmRangeSource";
import type { TranscriptSegment } from "../worker/model/transcriptionEngine";
import type { ImportPhase, ImportPipelineCoordinator } from "./importPipeline";
import { postHocRun } from "./postHocRun";
import type { FinalSegment } from "./recordingCoordinator";

const RATE = 16_000;
const FILE = new Blob(["x"]);

type Event = "open" | "coordinator:start" | `range:${number}` | "coordinator:stop" | "dispose";

function fakeSource(events: Event[], rangeCount: number, opts: { failAt?: number } = {}) {
  const pulls: number[] = [];
  const source: PcmRangeSource = {
    durationMs: rangeCount * 10_000,
    rangeCount,
    async *ranges(): AsyncGenerator<PcmRange, void, undefined> {
      for (let index = 0; index < rangeCount; index++) {
        if (opts.failAt === index) throw new Error(`range ${index} could not be read`);
        pulls.push(index);
        events.push(`range:${index}`);
        yield {
          index,
          startMs: index * 10_000,
          endMs: (index + 1) * 10_000,
          pcm: new Float32Array(10 * RATE),
        };
      }
    },
    dispose: vi.fn(async () => {
      events.push("dispose");
    }),
  };
  return { source, pulls };
}

function fakeCoordinator(
  events: Event[],
  opts: { failStart?: Error } = {},
): ImportPipelineCoordinator {
  return {
    start: vi.fn(async () => {
      events.push("coordinator:start");
      if (opts.failStart) throw opts.failStart;
    }),
    handleFinal: vi.fn(async () => {}),
    stop: vi.fn(async () => {
      events.push("coordinator:stop");
    }),
  };
}

interface DepsExtra {
  transcribeFile?: (pcm: Float32Array) => Promise<TranscriptSegment[]>;
  openSource?: (
    blob: Blob,
    hooks: { onScanProgress: (fraction: number) => void },
  ) => Promise<PcmRangeSource>;
}

function deps(
  events: Event[],
  source: PcmRangeSource,
  coordinator: ImportPipelineCoordinator,
  extra: DepsExtra = {},
) {
  const transcribeFile = vi.fn(
    extra.transcribeFile ?? (async (): Promise<TranscriptSegment[]> => []),
  );
  return {
    openSource: vi.fn(
      extra.openSource ??
        (async () => {
          events.push("open");
          return source;
        }),
    ),
    transcription: { coordinator, transcribeFile },
    transcribeFile,
  };
}

describe("postHocRun: one pass, one lifecycle", () => {
  it("opens the file, starts the coordinator once, walks every range once, then stops and disposes", async () => {
    const events: Event[] = [];
    const { source, pulls } = fakeSource(events, 3);
    const coordinator = fakeCoordinator(events);
    const phases: ImportPhase[] = [];

    await postHocRun(FILE, {
      ...deps(events, source, coordinator),
      onPhase: (p) => phases.push(p),
    });

    expect(phases).toEqual(["decoding", "transcribing"]);
    expect(events).toEqual([
      "open",
      "coordinator:start",
      "range:0",
      "range:1",
      "range:2",
      "coordinator:stop",
      "dispose",
    ]);
    expect(pulls).toEqual([0, 1, 2]);
    expect(coordinator.start).toHaveBeenCalledTimes(1);
    expect(coordinator.stop).toHaveBeenCalledTimes(1);
  });

  it("pulls each range exactly once, not twice", async () => {
    const events: Event[] = [];
    const { source, pulls } = fakeSource(events, 5);
    const coordinator = fakeCoordinator(events);

    await postHocRun(FILE, deps(events, source, coordinator));

    expect(pulls).toEqual([0, 1, 2, 3, 4]);
    expect(new Set(pulls).size).toBe(pulls.length);
  });

  it("reports how many ranges the recording was read as", async () => {
    const events: Event[] = [];
    const { source } = fakeSource(events, 3);
    const coordinator = fakeCoordinator(events);

    const result = await postHocRun(FILE, deps(events, source, coordinator));

    expect(result.rangeCount).toBe(3);
    expect(result.timeline).toBeNull();
  });
});

describe("postHocRun: one pass, one lifecycle", () => {
  it("writes every transcribed segment through the coordinator, in time order", async () => {
    const events: Event[] = [];
    const { source } = fakeSource(events, 3);
    const coordinator = fakeCoordinator(events);
    const seen: FinalSegment[] = [];

    await postHocRun(FILE, {
      ...deps(events, source, coordinator, {
        transcribeFile: async (): Promise<TranscriptSegment[]> => [
          { text: "said", startMs: 0, endMs: 1000 },
        ],
      }),
      onSegment: (segment: FinalSegment) => seen.push(segment),
    });

    // Ranges 1 and 2 are transcribed with the previous range's 2 s tail as
    // lead-in, so a segment the engine reports at local 0 really does sit 2 s
    // before the range's own start on the recording's clock.
    expect(seen.map((s) => s.startMs)).toEqual([0, 8_000, 18_000]);
    const handleFinal = coordinator.handleFinal as ReturnType<typeof vi.fn>;
    expect(handleFinal.mock.calls.map((call) => call[0])).toEqual(seen);
  });
});

/**
 * Block C's C1(c): a segment reaching the LAST range's buffer end is withheld
 * by `createRangeTranscriber` in case a next range would hear it whole
 * (`rangeWindowing.ts`'s defer window) — there being no next range at all,
 * only `postHocRun` calling `transcriber.flush()` after the range loop gets
 * it out. That call sits after the WHOLE loop, not at the loop body's own
 * end, specifically so Block B's early `break` (see the loop below, fired
 * when neither consumer is left) cannot skip it.
 */
describe("postHocRun: Block C — flushes the last range’s withheld segment", () => {
  it("flushes a segment withheld by the final range once the range loop has run its course", async () => {
    const events: Event[] = [];
    const coordinator = fakeCoordinator(events);
    const seen: FinalSegment[] = [];
    const source: PcmRangeSource = {
      durationMs: 10_000,
      rangeCount: 1,
      async *ranges(): AsyncGenerator<PcmRange, void, undefined> {
        yield { index: 0, startMs: 0, endMs: 10_000, pcm: new Float32Array(10 * RATE) };
      },
      dispose: vi.fn(async () => {}),
    };
    // Reaches this (single, first, no-lead-in) range's buffer end at 10 s —
    // exactly the shape the defer window withholds, since a next range's 2 s
    // lead-in could in principle still recover it whole.
    const transcribeFile = vi.fn(
      async (): Promise<TranscriptSegment[]> => [
        { text: "cut off at the very end", startMs: 9000, endMs: 10_000 },
      ],
    );

    await postHocRun(FILE, {
      openSource: vi.fn(async () => source),
      transcription: { coordinator, transcribeFile },
      onSegment: (segment: FinalSegment) => seen.push(segment),
    });

    // Had `flush()` not run, this segment would still be sitting in the
    // transcriber's `pending` and never reach the transcript at all.
    expect(seen).toEqual([{ text: "cut off at the very end", startMs: 9000, endMs: 10_000 }]);
    expect(coordinator.handleFinal).toHaveBeenCalledWith(seen[0]);
  });

  /**
   * The only way this loop's `break` fires is a speakers-only pass with no
   * `transcription` at all (`!transcriber && !diarization` — see
   * `postHocRun.ts`), so there is never a live transcriber whose `flush()`
   * needs the break-survival guarantee in the SAME run that breaks. This
   * confirms the other half: placing the call after the loop, unconditional
   * on `transcriber`, does not choke on a pass that has none — the
   * `transcriber?.flush()` call is exercised (as a no-op) on exactly the path
   * that breaks.
   */
  it("does not error calling flush on a speakers-only pass that breaks out of the loop early", async () => {
    const events: Event[] = [];
    const { source, pulls } = fakeSource(events, 5);
    const consumer = {
      begin: vi.fn(async () => {}),
      segmentAndEmbedRange: vi.fn(async () => {
        throw new Error("embedder session died");
      }),
      finish: vi.fn(async () => []),
    };

    await expect(
      postHocRun(FILE, {
        openSource: vi.fn(async () => {
          events.push("open");
          return source;
        }),
        diarization: consumer,
      }),
    ).resolves.not.toThrow();

    // The break fired after range 0 — confirms this run actually exercised
    // the path `flush()`'s placement has to survive.
    expect(pulls).toEqual([0]);
  });
});

function fakeDiarization(timeline = [{ startMs: 0, endMs: 1000, speaker: 0 }]) {
  const received: { length: number; startMs: number }[] = [];
  let begun = 0;
  const consumer = {
    begin: vi.fn(async () => {
      begun += 1;
    }),
    segmentAndEmbedRange: vi.fn(async (pcm: Float32Array, startMs: number) => {
      received.push({ length: pcm.length, startMs });
    }),
    finish: vi.fn(async () => timeline),
  };
  return { consumer, received, begun: () => begun };
}

/**
 * R2: one pass feeds both consumers. Before this, the import path decoded the
 * blob and the speaker path decoded the same blob again, because
 * `runDiarization` received the `Blob` rather than the PCM.
 */
describe("postHocRun: one pass, both consumers", () => {
  it("feeds every range to both consumers, in order, and clusters once at the end", async () => {
    const events: Event[] = [];
    const { source, pulls } = fakeSource(events, 3);
    const coordinator = fakeCoordinator(events);
    const { consumer, received } = fakeDiarization();

    const result = await postHocRun(FILE, {
      ...deps(events, source, coordinator),
      diarization: consumer,
    });

    // Each range pulled ONCE, not once per consumer.
    expect(pulls).toEqual([0, 1, 2]);
    expect(received.map((r) => r.startMs)).toEqual([0, 10_000, 20_000]);
    expect(consumer.begin).toHaveBeenCalledTimes(1);
    expect(consumer.finish).toHaveBeenCalledTimes(1);
    expect(result.timeline).toEqual([{ startMs: 0, endMs: 1000, speaker: 0 }]);
  });
  /**
   * Both worker entry points transfer buffer ownership, so whichever runs first
   * would leave the other a zero-length `Float32Array` — an empty transcript or
   * an empty timeline, with nothing thrown at all. This fake transfers for real.
   */
  it("gives the second consumer PCM the first one cannot detach", async () => {
    const events: Event[] = [];
    const { source } = fakeSource(events, 3);
    const coordinator = fakeCoordinator(events);
    const { consumer, received } = fakeDiarization();

    await postHocRun(FILE, {
      ...deps(events, source, coordinator, {
        transcribeFile: async (pcm: Float32Array): Promise<TranscriptSegment[]> => {
          // What Comlink does to a transferred buffer.
          structuredClone(pcm.buffer, { transfer: [pcm.buffer] });
          return [];
        },
      }),
      diarization: consumer,
    });

    // Non-empty for EVERY range, including range 0 — the one whose buffer the
    // transcriber receives without a lead-in and therefore detaches directly.
    expect(received.map((r) => r.length)).toEqual([10 * RATE, 10 * RATE, 10 * RATE]);
  });
});

describe("postHocRun: one pass, both consumers", () => {
  it("runs a speakers-only pass without reopening the transcript session (the meeting’s second pass)", async () => {
    const events: Event[] = [];
    const { source, pulls } = fakeSource(events, 2);
    const { consumer, received } = fakeDiarization();

    const result = await postHocRun(FILE, {
      openSource: vi.fn(async () => {
        events.push("open");
        return source;
      }),
      diarization: consumer,
    });

    expect(pulls).toEqual([0, 1]);
    expect(received).toHaveLength(2);
    expect(result.timeline).not.toBeNull();
    // No coordinator at all: a second pass must not rewrite .txt/.srt or open a
    // second session for a recording that already has one.
    expect(events).toEqual(["open", "range:0", "range:1", "dispose"]);
  });

  it("does not cluster when no speaker consumer took part", async () => {
    const events: Event[] = [];
    const { source } = fakeSource(events, 2);
    const coordinator = fakeCoordinator(events);

    const result = await postHocRun(FILE, deps(events, source, coordinator));
    expect(result.timeline).toBeNull();
  });
  /**
   * SD-3 for the combined pass. The speaker half enriches a transcript; the
   * transcript half IS the output. So a dead embedder costs the speakers and
   * nothing else — it used to reject the whole pass, which sent `App.tsx` down
   * the import-failed branch and discarded a transcript that had already been
   * written to disk and drawn on screen.
   */
  it("keeps transcribing — and keeps the transcript — when the speaker consumer dies mid-run", async () => {
    const events: Event[] = [];
    const { source } = fakeSource(events, 3);
    const coordinator = fakeCoordinator(events);
    const { consumer } = fakeDiarization();
    const boom = new Error("embedder session died");
    consumer.segmentAndEmbedRange = vi.fn(async () => {
      throw boom;
    });
    const base = deps(events, source, coordinator);

    const result = await postHocRun(FILE, { ...base, diarization: consumer });

    // The transcription half ran to the end, over every range.
    expect(base.transcribeFile).toHaveBeenCalledTimes(3);
    // No timeline, and the reason why — the shape `App.tsx` routes to SD-3.
    expect(result.timeline).toBeNull();
    expect(result.diarizationError).toBe(boom);
    // Switched off after the first failure rather than retried per range: a
    // worker whose session died answers every later range identically, and the
    // retries would cost the whole remaining runtime for the same result.
    expect(consumer.segmentAndEmbedRange).toHaveBeenCalledTimes(1);
    expect(consumer.finish).not.toHaveBeenCalled();
    expect(source.dispose).toHaveBeenCalledTimes(1);
    expect(coordinator.stop).toHaveBeenCalledTimes(1);
  });
});

describe("postHocRun: one pass, both consumers", () => {
  /**
   * B2 (R20 follow-up). The meeting's on-demand speaker pass runs with no
   * `transcription` and no `onSegment` — once its one consumer has failed,
   * nothing in the loop body does anything more. Before this fix the loop
   * kept pulling and decoding every remaining range anyway: pure decode work
   * for a result nobody reads, with the decode time indistinguishable from
   * outside from "the run is still working".
   */
  it("stops pulling ranges once the only consumer has failed, on a speakers-only pass", async () => {
    const events: Event[] = [];
    const { source, pulls } = fakeSource(events, 5);
    const { consumer } = fakeDiarization();
    const boom = new Error("embedder session died");
    consumer.segmentAndEmbedRange = vi.fn(async () => {
      throw boom;
    });

    const result = await postHocRun(FILE, {
      openSource: vi.fn(async () => {
        events.push("open");
        return source;
      }),
      diarization: consumer,
    });

    // Only the range that triggered the failure was ever pulled from the
    // source — the loop broke instead of decoding the other 4.
    expect(pulls).toEqual([0]);
    expect(result.diarizationError).toBe(boom);
    expect(result.timeline).toBeNull();
    expect(consumer.finish).not.toHaveBeenCalled();
    // Breaking out of `for await` still runs the generator's `return()`, so
    // teardown is unaffected by stopping early.
    expect(source.dispose).toHaveBeenCalledTimes(1);
  });
});

describe("postHocRun: one pass, both consumers", () => {
  it("contains a failing begin() the same way — the run is a transcription run that lost its speakers", async () => {
    const events: Event[] = [];
    const { source } = fakeSource(events, 2);
    const coordinator = fakeCoordinator(events);
    const { consumer } = fakeDiarization();
    const boom = new Error("models unavailable offline");
    consumer.begin = vi.fn(async () => {
      throw boom;
    });
    const base = deps(events, source, coordinator);

    const result = await postHocRun(FILE, { ...base, diarization: consumer });

    expect(base.transcribeFile).toHaveBeenCalledTimes(2);
    expect(consumer.segmentAndEmbedRange).not.toHaveBeenCalled();
    expect(result.diarizationError).toBe(boom);
  });

  it("contains a failing finish() too — every range embedded, only the clustering died", async () => {
    const events: Event[] = [];
    const { source } = fakeSource(events, 2);
    const coordinator = fakeCoordinator(events);
    const { consumer } = fakeDiarization();
    const boom = new Error("clustering ran out of memory");
    consumer.finish = vi.fn(async () => {
      throw boom;
    });

    const result = await postHocRun(FILE, {
      ...deps(events, source, coordinator),
      diarization: consumer,
    });

    expect(consumer.segmentAndEmbedRange).toHaveBeenCalledTimes(2);
    expect(result.timeline).toBeNull();
    expect(result.diarizationError).toBe(boom);
  });
});

describe("postHocRun: one pass, both consumers", () => {
  /**
   * Review findings #8 + #9. Two consecutive empty ranges used to be handed to
   * the speaker consumer as the SAME module-level empty `Float32Array`; the
   * first hand-off transfers it, which detaches it process-wide, and a detached
   * array reads as length 0 — indistinguishable from a legitimately empty one.
   * The counting half is what makes "minutes of this recording decoded to
   * nothing" visible at all.
   */
  it("skips the speaker consumer for empty ranges, counts them, and never reuses one empty buffer", async () => {
    const { consumer, received } = fakeDiarization();
    const buffers: ArrayBufferLike[] = [];
    const source: PcmRangeSource = {
      durationMs: 30_000,
      rangeCount: 3,
      async *ranges(): AsyncGenerator<PcmRange, void, undefined> {
        for (const index of [0, 1, 2]) {
          // Ranges 0 and 1 decode to nothing; range 2 has audio.
          const pcm = index === 2 ? new Float32Array(10 * RATE) : new Float32Array(0);
          buffers.push(pcm.buffer);
          yield { index, startMs: index * 10_000, endMs: (index + 1) * 10_000, pcm };
        }
      },
      dispose: vi.fn(async () => {}),
    };

    const result = await postHocRun(FILE, {
      openSource: vi.fn(async () => source),
      diarization: consumer,
    });

    // Only the range that had audio reached the consumer.
    expect(received.map((r) => r.startMs)).toEqual([20_000]);
    expect(result.emptyRanges).toBe(2);
    // Distinct buffers: one shared singleton would make these the same object,
    // and detaching it once would silently empty every later empty range.
    expect(buffers[0]).not.toBe(buffers[1]);
  });
  it("still shows the transcriber an empty range, so the next range does not splice across the gap", async () => {
    const events: Event[] = [];
    const coordinator = fakeCoordinator(events);
    const seen: number[] = [];
    const source: PcmRangeSource = {
      durationMs: 20_000,
      rangeCount: 2,
      async *ranges(): AsyncGenerator<PcmRange, void, undefined> {
        yield { index: 0, startMs: 0, endMs: 10_000, pcm: new Float32Array(0) };
        yield { index: 1, startMs: 10_000, endMs: 20_000, pcm: new Float32Array(10 * RATE) };
      },
      dispose: vi.fn(async () => {}),
    };

    const result = await postHocRun(FILE, {
      openSource: vi.fn(async () => source),
      transcription: {
        coordinator,
        transcribeFile: vi.fn(async (pcm: Float32Array): Promise<TranscriptSegment[]> => {
          seen.push(pcm.length);
          return [];
        }),
      },
    });

    // The empty range early-returns inside the transcriber (it drops its
    // overlap tail there), so only the range with audio reaches the engine —
    // and it arrives with NO lead-in from before the gap.
    expect(seen).toEqual([10 * RATE]);
    expect(result.emptyRanges).toBe(1);
  });
});

describe("postHocRun: one pass, both consumers", () => {
  /**
   * Review finding #1, owner decision: a failing range marks a gap and the run
   * goes on. The marker travels the ordinary segment path on purpose — that is
   * the one route that reaches `.txt`, `.srt`, the `SessionStore` and the
   * screen at once, so the gap survives into the exported file rather than
   * living only in a status line the user can dismiss.
   */
  it("writes a gap marker for a failed range and keeps transcribing the rest", async () => {
    const events: Event[] = [];
    const coordinator = fakeCoordinator(events);
    const seen: FinalSegment[] = [];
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
      onSegment: (segment: FinalSegment) => seen.push(segment),
    });

    // The run did not end at range 1.
    expect(transcribeFile).toHaveBeenCalledTimes(2);
    expect(result.failedRanges).toBe(1);
    // The gap is IN the transcript, spanning exactly the range that was lost,
    // and it went through the coordinator like any other segment.
    expect(seen).toHaveLength(1);
    expect(seen[0].startMs).toBe(10_000);
    expect(seen[0].endMs).toBe(20_000);
    expect(seen[0].text).toContain("nicht gelesen werden");
    expect(coordinator.handleFinal).toHaveBeenCalledWith(seen[0]);
    // A failed range is not an "empty" one: they are different facts and the
    // caller words them differently.
    expect(result.emptyRanges).toBe(0);
  });
});

describe("postHocRun: one pass, both consumers", () => {
  it('reports no error at all when the speaker half succeeded — the flag means "failed", not "absent"', async () => {
    const events: Event[] = [];
    const { source } = fakeSource(events, 2);
    const coordinator = fakeCoordinator(events);
    const { consumer } = fakeDiarization();

    const withSpeakers = await postHocRun(FILE, {
      ...deps(events, source, coordinator),
      diarization: consumer,
    });
    const without = await postHocRun(
      FILE,
      deps(events, fakeSource(events, 2).source, fakeCoordinator(events)),
    );

    expect(withSpeakers.diarizationError).toBeUndefined();
    expect(without.diarizationError).toBeUndefined();
  });
});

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
