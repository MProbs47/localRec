import { describe, expect, it } from "vitest";
import type { DiarizationEngine, LocalSpeechSegment } from "./DiarizationEngine";
import { createRangedDiarizer } from "./diarize";

const SAMPLE_RATE = 16000;
const A = new Float32Array([1, 0.02]);
const B = new Float32Array([0.01, 1]);

/** Embeds a slice by recovering its segment's start time from the subarray's offset, as `diarize.test.ts` does. */
function fakeEngine(
  segments: LocalSpeechSegment[],
  embeddingByStartMs: Map<number, Float32Array>,
): DiarizationEngine {
  const embedOne = (slice: Float32Array) =>
    embeddingByStartMs.get(
      Math.round((slice.byteOffset / Float32Array.BYTES_PER_ELEMENT / SAMPLE_RATE) * 1000),
    ) as Float32Array;
  return {
    async load() {},
    async segment() {
      return segments;
    },
    async embed(slice) {
      return embedOne(slice);
    },
    async embedBatch(slices) {
      return slices.map(embedOne);
    },
    dispose() {},
  };
}

describe("createRangedDiarizer: speaker pass numbers (SPEAKER_PASS_STATS)", () => {
  it("reports the counts and per-speaker seconds of a finished pass as one numbers-only detail", async () => {
    // Worked example: speaker A holds 2 s + 3 s, speaker B 2 s; every segment
    // clears the 1.5 s reliability floor and B's 2/7 share clears the 10 % floor.
    const engine = fakeEngine(
      [
        { startMs: 0, endMs: 2000 },
        { startMs: 2000, endMs: 4000 },
        { startMs: 4000, endMs: 7000 },
      ],
      new Map([
        [0, A],
        [2000, B],
        [4000, A],
      ]),
    );
    const details: string[] = [];
    const ranged = createRangedDiarizer(engine, {}, (detail) => details.push(detail));

    await ranged.segmentAndEmbedRange(new Float32Array(SAMPLE_RATE * 7), 0);
    ranged.finish({ clustering: { mode: "auto", distanceThreshold: 0.5 } });

    expect(details).toEqual([
      "segments=3 reliable=3 known=auto phase1=[5.0, 2.0]s → speakers=[5.0, 2.0]s",
    ]);
  });
});
