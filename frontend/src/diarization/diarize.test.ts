import { describe, expect, it, vi } from "vitest";
import type { DiarizationEngine, LocalSpeechSegment } from "./DiarizationEngine";
import type { FinishDiarizationOptions, RangedDiarizerOptions } from "./diarize";
import { createRangedDiarizer, mergeAdjacentSameSpeaker } from "./diarize";
import type { SpeakerTurn } from "./types";

const SAMPLE_RATE = 16000;

/**
 * A fake engine driven entirely by the test: it returns the given local
 * segments, and embeds a slice by recovering its segment's start time from the
 * subarray's byte offset (`diarize` embeds in length-bucketed batch ORDER, not
 * segment order, so the fake can't rely on call position). No model, no
 * pyannote, no onnxruntime — exactly the substitutability the DiarizationEngine
 * seam promises.
 */
function fakeEngine(
  segments: LocalSpeechSegment[],
  embeddingByStartMs: Map<number, Float32Array>,
): DiarizationEngine & { embedCalls: Float32Array[]; embedBatchSizes: number[] } {
  const embedCalls: Float32Array[] = [];
  const embedBatchSizes: number[] = [];
  const embedOne = (slice: Float32Array): Float32Array => {
    embedCalls.push(slice);
    const startMs = Math.round(
      (slice.byteOffset / Float32Array.BYTES_PER_ELEMENT / SAMPLE_RATE) * 1000,
    );
    return embeddingByStartMs.get(startMs)!;
  };
  return {
    embedCalls,
    embedBatchSizes,
    async load() {},
    async segment() {
      return segments;
    },
    async embed(slice) {
      return embedOne(slice);
    },
    async embedBatch(slices) {
      embedBatchSizes.push(slices.length);
      return slices.map(embedOne);
    },
    dispose() {},
  };
}

const v = (...xs: number[]) => new Float32Array(xs);

/**
 * A whole recording is a run with exactly ONE range — there is no separate
 * whole-file entry point any more (plan 011, U5). These are the pre-ranging
 * tests, driven through the ranged API, so the labels they lock in are the
 * labels the ranged path produces.
 */
async function diarize(
  pcm: Float32Array,
  engine: DiarizationEngine,
  options: RangedDiarizerOptions & FinishDiarizationOptions,
) {
  const ranged = createRangedDiarizer(engine, options);
  await ranged.segmentAndEmbedRange(pcm, 0);
  return ranged.finish(options);
}

describe("a single-range run (what a whole file is now)", () => {
  it("returns an empty timeline when no speech is detected", async () => {
    const engine = fakeEngine([], new Map());
    const timeline = await diarize(new Float32Array(16000), engine, {
      clustering: { mode: "auto", distanceThreshold: 0.5 },
    });
    expect(timeline).toEqual([]);
  });

  it("clusters segments into speakers and merges adjacent same-speaker turns", async () => {
    // Speaker A at 0-1s and 2-3s, speaker B at 1-2s. Embeddings: A ~ (1,0), B ~ (0,1).
    const segments: LocalSpeechSegment[] = [
      { startMs: 0, endMs: 1000 },
      { startMs: 1000, endMs: 2000 },
      { startMs: 2000, endMs: 3000 },
    ];
    const embeddings = new Map<number, Float32Array>([
      [0, v(1, 0.02)],
      [1000, v(0.01, 1)],
      [2000, v(0.98, 0)],
    ]);
    const engine = fakeEngine(segments, embeddings);
    const timeline = await diarize(new Float32Array(16000 * 3), engine, {
      clustering: { mode: "auto", distanceThreshold: 0.5 },
    });

    // Two speakers; A and A' are separate turns (B interrupts), so NOT merged.
    expect(timeline).toHaveLength(3);
    expect(timeline[0].speaker).toBe(timeline[2].speaker); // both A
    expect(timeline[0].speaker).not.toBe(timeline[1].speaker); // B differs
    expect(timeline.map((t) => [t.startMs, t.endMs])).toEqual([
      [0, 1000],
      [1000, 2000],
      [2000, 3000],
    ]);
  });

  it("slices the PCM per segment by ms → sample index", async () => {
    const segments: LocalSpeechSegment[] = [{ startMs: 500, endMs: 1500 }];
    const engine = fakeEngine(segments, new Map([[500, v(1, 0)]]));
    const pcm = new Float32Array(16000 * 2);
    await diarize(pcm, engine, { clustering: { mode: "auto", distanceThreshold: 0.5 } });
    // 500ms..1500ms at 16kHz = samples 8000..24000, clamped to 32000 length → length 16000.
    expect(engine.embedCalls[0].length).toBe(16000);
  });
});

describe("a single-range run (what a whole file is now)", () => {
  it("embeds in length-bucketed batches of the configured size (roadmap 1a)", async () => {
    // Five 1 s segments; batchSize 2 → batches of 2, 2, 1. Every segment is still
    // embedded exactly once and labelled, and the timeline is complete.
    const segments: LocalSpeechSegment[] = Array.from({ length: 5 }, (_, i) => ({
      startMs: i * 1000,
      endMs: i * 1000 + 1000,
    }));
    const embeddings = new Map<number, Float32Array>(segments.map((s) => [s.startMs, v(1, 0)]));
    const engine = fakeEngine(segments, embeddings);
    const timeline = await diarize(new Float32Array(16000 * 5), engine, {
      clustering: { mode: "auto", distanceThreshold: 0.5 },
      embedBatchSize: 2,
    });

    expect(engine.embedBatchSizes).toEqual([2, 2, 1]);
    expect(engine.embedCalls).toHaveLength(5); // each segment embedded exactly once
    // All one speaker → one merged turn spanning the whole recording.
    expect(timeline).toEqual([{ startMs: 0, endMs: 5000, speaker: 0 }]);
  });

  it("length-buckets so a batch groups near-equal-length segments", async () => {
    // Mixed durations, batchSize 2. Sorted by duration: 500,1000,1500,3000 →
    // batches [500,1000] then [1500,3000]. Assert the fake saw them so grouped.
    const segments: LocalSpeechSegment[] = [
      { startMs: 0, endMs: 3000 }, // 3000ms
      { startMs: 3000, endMs: 3500 }, // 500ms
      { startMs: 4000, endMs: 5500 }, // 1500ms
      { startMs: 6000, endMs: 7000 }, // 1000ms
    ];
    const embeddings = new Map<number, Float32Array>(segments.map((s) => [s.startMs, v(1, 0)]));
    const engine = fakeEngine(segments, embeddings);
    await diarize(new Float32Array(16000 * 8), engine, {
      clustering: { mode: "auto", distanceThreshold: 0.5 },
      embedBatchSize: 2,
    });
    // First batch = the two shortest (500ms@3000, 1000ms@6000); lengths 8000, 16000.
    expect(
      [engine.embedCalls[0].length, engine.embedCalls[1].length].sort((a, b) => a - b),
    ).toEqual([8000, 16000]);
    // Second batch = the two longest (1500ms@4000, 3000ms@0); lengths 24000, 48000.
    expect(
      [engine.embedCalls[2].length, engine.embedCalls[3].length].sort((a, b) => a - b),
    ).toEqual([24000, 48000]);
  });
});

const A = v(1, 0.02);
const B = v(0.01, 1);

/** An engine whose segments and embeddings are chosen per RANGE, keyed by the range's own PCM length. */
function rangedEngine(perRange: { segments: LocalSpeechSegment[]; embedding: Float32Array }[]) {
  let call = -1;
  const segmentCalls: number[] = [];
  const engine: DiarizationEngine = {
    async load() {},
    async segment(pcm) {
      call += 1;
      segmentCalls.push(pcm.length);
      return perRange[call]?.segments ?? [];
    },
    async embed() {
      return perRange[call].embedding;
    },
    async embedBatch(slices) {
      return slices.map(() => perRange[call].embedding);
    },
    dispose() {},
  };
  return { engine, segmentCalls };
}

/**
 * The ranged half (plan 011, U4/KTD6). `diarize` above IS this pipeline with
 * one range, so those tests already cover the shared path; what is asserted
 * here is everything that only exists once there are SEVERAL ranges — global
 * offsets, one clustering call over the whole recording, and an accumulator
 * that cannot leak between runs.
 */
describe("createRangedDiarizer", () => {
  it("offsets each range’s segment times onto the recording’s clock", async () => {
    const { engine } = rangedEngine([
      { segments: [{ startMs: 0, endMs: 2000 }], embedding: A },
      { segments: [{ startMs: 500, endMs: 2500 }], embedding: A },
      { segments: [{ startMs: 1000, endMs: 3000 }], embedding: A },
    ]);
    const ranged = createRangedDiarizer(engine);

    // The fake returns times LOCAL to each range; only the offset can make
    // them global.
    await ranged.segmentAndEmbedRange(new Float32Array(16000 * 10), 0);
    await ranged.segmentAndEmbedRange(new Float32Array(16000 * 10), 10_000);
    await ranged.segmentAndEmbedRange(new Float32Array(16000 * 10), 20_000);

    expect(ranged.accumulated().map((s) => [s.startMs, s.endMs])).toEqual([
      [0, 2000],
      [10_500, 12_500],
      [21_000, 23_000],
    ]);
  });

  it("clusters one array covering every range’s segments, in time order", async () => {
    const { engine } = rangedEngine([
      { segments: [{ startMs: 0, endMs: 3000 }], embedding: A },
      { segments: [{ startMs: 0, endMs: 3000 }], embedding: B },
      { segments: [{ startMs: 0, endMs: 3000 }], embedding: A },
    ]);
    const ranged = createRangedDiarizer(engine);
    for (let i = 0; i < 3; i++)
      await ranged.segmentAndEmbedRange(new Float32Array(16000 * 10), i * 10_000);

    const accumulated = ranged.accumulated();
    expect(accumulated).toHaveLength(3);
    for (let i = 1; i < accumulated.length; i++) {
      expect(accumulated[i].startMs).toBeGreaterThan(accumulated[i - 1].startMs);
    }

    // A whole-recording decision: the speaker in range 0 and the speaker in
    // range 2 are recognised as the SAME person, which per-range clustering
    // could not possibly determine.
    const timeline = ranged.finish({ clustering: { mode: "auto", distanceThreshold: 0.5 } });
    expect(timeline).toHaveLength(3);
    expect(timeline[0].speaker).toBe(timeline[2].speaker);
    expect(timeline[0].speaker).not.toBe(timeline[1].speaker);
  });
});

describe("createRangedDiarizer", () => {
  it("merges a turn split by a range boundary back into one, when both halves are the same speaker (R9)", async () => {
    // One person talking straight through the 10 s boundary: range 0 ends
    // mid-sentence at 10 s, range 1 picks it up at 0 s local.
    const { engine } = rangedEngine([
      { segments: [{ startMs: 4000, endMs: 10_000 }], embedding: A },
      { segments: [{ startMs: 0, endMs: 6000 }], embedding: A },
    ]);
    const ranged = createRangedDiarizer(engine);
    await ranged.segmentAndEmbedRange(new Float32Array(16000 * 10), 0);
    await ranged.segmentAndEmbedRange(new Float32Array(16000 * 10), 10_000);

    const timeline = ranged.finish({ clustering: { mode: "auto", distanceThreshold: 0.5 } });
    expect(timeline).toEqual([{ startMs: 4000, endMs: 16_000, speaker: 0 }]);
  });

  it("lets the share floor and the known count see whole-recording totals", async () => {
    // Speaker B holds 4 % of the recording — below the 10 % floor — but only
    // whole-recording totals can tell: inside its OWN range B holds 100 %.
    const { engine } = rangedEngine([
      { segments: [{ startMs: 0, endMs: 60_000 }], embedding: A },
      { segments: [{ startMs: 0, endMs: 3000 }], embedding: B },
      { segments: [{ startMs: 0, endMs: 60_000 }], embedding: A },
    ]);
    const ranged = createRangedDiarizer(engine);
    for (let i = 0; i < 3; i++)
      await ranged.segmentAndEmbedRange(new Float32Array(16000 * 60), i * 60_000);

    const folded = ranged.finish({
      clustering: { mode: "auto", distanceThreshold: 0.5 },
      minSpeakerShare: 0.1,
    });
    expect(new Set(folded.map((t) => t.speaker)).size).toBe(1);

    // And a user-stated count overrides that floor, over the same whole-recording population.
    const kept = ranged.finish({
      clustering: { mode: "auto", distanceThreshold: 0.5 },
      minSpeakerShare: 0.1,
      knownSpeakerCount: 2,
    });
    expect(new Set(kept.map((t) => t.speaker)).size).toBe(2);
  });
});

describe("createRangedDiarizer", () => {
  it("a range with no detected speech contributes nothing and does not shift later offsets", async () => {
    const { engine } = rangedEngine([
      { segments: [{ startMs: 1000, endMs: 3000 }], embedding: A },
      { segments: [], embedding: A },
      { segments: [{ startMs: 1000, endMs: 3000 }], embedding: A },
    ]);
    const ranged = createRangedDiarizer(engine);
    for (let i = 0; i < 3; i++)
      await ranged.segmentAndEmbedRange(new Float32Array(16000 * 10), i * 10_000);

    expect(ranged.accumulated().map((s) => s.startMs)).toEqual([1000, 21_000]);
  });

  it("skips an empty range without asking the model anything", async () => {
    const { engine, segmentCalls } = rangedEngine([
      { segments: [{ startMs: 0, endMs: 1000 }], embedding: A },
    ]);
    const ranged = createRangedDiarizer(engine);

    await ranged.segmentAndEmbedRange(new Float32Array(0), 0);

    expect(segmentCalls).toEqual([]);
    expect(ranged.accumulated()).toEqual([]);
  });

  it("a second run resets the accumulator instead of inheriting the first run’s embeddings", async () => {
    const { engine } = rangedEngine([
      { segments: [{ startMs: 0, endMs: 3000 }], embedding: A },
      { segments: [{ startMs: 0, endMs: 3000 }], embedding: B },
    ]);
    const ranged = createRangedDiarizer(engine);

    await ranged.segmentAndEmbedRange(new Float32Array(16000 * 10), 0);
    expect(ranged.accumulated()).toHaveLength(1);

    ranged.reset();
    expect(ranged.accumulated()).toEqual([]);

    await ranged.segmentAndEmbedRange(new Float32Array(16000 * 10), 0);
    expect(ranged.accumulated()).toHaveLength(1);
    // The second run's timeline sees one speaker, not two — the first run's
    // embedding is genuinely gone.
    expect(ranged.finish({ clustering: { mode: "auto", distanceThreshold: 0.5 } })).toHaveLength(1);
  });
});

describe("createRangedDiarizer", () => {
  it("returns an empty timeline for a recording with nothing in it, without throwing", async () => {
    const { engine } = rangedEngine([]);
    const ranged = createRangedDiarizer(engine);

    await ranged.segmentAndEmbedRange(new Float32Array(16000 * 10), 0);
    expect(ranged.finish({ clustering: { mode: "auto", distanceThreshold: 0.5 } })).toEqual([]);
  });

  it("embeds range by range — the batching pool is one range, not the recording", async () => {
    const embedBatch = vi.fn(async (slices: readonly Float32Array[]) => slices.map(() => A));
    const perRangeSegments: LocalSpeechSegment[][] = [
      Array.from({ length: 3 }, (_, i) => ({ startMs: i * 1000, endMs: i * 1000 + 1000 })),
      Array.from({ length: 3 }, (_, i) => ({ startMs: i * 1000, endMs: i * 1000 + 1000 })),
    ];
    let call = -1;
    const engine: DiarizationEngine = {
      async load() {},
      async segment() {
        call += 1;
        return perRangeSegments[call] ?? [];
      },
      async embed() {
        return A;
      },
      embedBatch,
      dispose() {},
    };

    const ranged = createRangedDiarizer(engine, { embedBatchSize: 16 });
    await ranged.segmentAndEmbedRange(new Float32Array(16000 * 10), 0);
    await ranged.segmentAndEmbedRange(new Float32Array(16000 * 10), 10_000);

    // Two calls of 3, not one call of 6: a range is embedded when it arrives,
    // because holding every range's PCM to batch across them is exactly the
    // retention this plan removes.
    expect(embedBatch.mock.calls.map((c) => c[0].length)).toEqual([3, 3]);
  });
});

describe("mergeAdjacentSameSpeaker", () => {
  it("merges consecutive same-speaker turns and keeps timestamps monotonic", () => {
    const turns: SpeakerTurn[] = [
      { startMs: 0, endMs: 1000, speaker: 0 },
      { startMs: 1000, endMs: 2000, speaker: 0 },
      { startMs: 2000, endMs: 2500, speaker: 1 },
    ];
    expect(mergeAdjacentSameSpeaker(turns)).toEqual([
      { startMs: 0, endMs: 2000, speaker: 0 },
      { startMs: 2000, endMs: 2500, speaker: 1 },
    ]);
  });

  it("a single speaker throughout collapses to one turn", () => {
    const turns: SpeakerTurn[] = [
      { startMs: 0, endMs: 1000, speaker: 0 },
      { startMs: 1000, endMs: 2000, speaker: 0 },
    ];
    expect(mergeAdjacentSameSpeaker(turns)).toEqual([{ startMs: 0, endMs: 2000, speaker: 0 }]);
  });
});
