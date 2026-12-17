import { describe, expect, it, vi } from "vitest";
import { type PcmRange, PcmRangeReadError, type PcmRangeSource } from "../audio/pcmRangeSource";
import type { TranscriptSegment } from "../worker/model/transcriptionEngine";
import { postHocRun } from "./postHocRun";
import { deps, type Event, FILE, fakeCoordinator, fakeSource, RATE } from "./postHocRun.harness";
import type { FinalSegment } from "./recordingCoordinator";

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

// R2: one pass feeds both consumers; the blob used to be decoded twice.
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
  // Both worker entry points transfer buffer ownership; this fake transfers for real.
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
  // SD-3: a dead embedder costs the speakers and nothing else; it used to discard the written transcript.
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
    // Switched off after the first failure rather than retried per range.
    expect(consumer.segmentAndEmbedRange).toHaveBeenCalledTimes(1);
    expect(consumer.finish).not.toHaveBeenCalled();
    expect(source.dispose).toHaveBeenCalledTimes(1);
    expect(coordinator.stop).toHaveBeenCalledTimes(1);
  });
});

describe("postHocRun: one pass, both consumers", () => {
  // B2 (R20 follow-up): once the only consumer has failed, the loop must stop decoding the remaining ranges.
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

    expect(pulls).toEqual([0]);
    expect(result.diarizationError).toBe(boom);
    expect(result.timeline).toBeNull();
    expect(consumer.finish).not.toHaveBeenCalled();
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
  // Review findings #8 + #9: empty ranges must not share one module-level empty array (detached on transfer).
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
  // Review finding #1, owner decision: a failing range marks a gap in the transcript and the run goes on.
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
