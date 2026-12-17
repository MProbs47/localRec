/**
 * The shared seam handling (plan 011, KTD7). `offsetSegments` and
 * `commitSegments` moved here from `liveBlockDriver.ts` unchanged and keep
 * their own coverage there through the driver's tests; what is asserted below
 * is the contract both consumers now depend on, plus the two lead-in helpers
 * the ranged path added, plus `commitSegments`'s optional defer window (plan
 * 011 Block C) that only the ranged path opts into — `importPipeline.test.ts`
 * covers how `createRangeTranscriber` actually resolves a deferred segment.
 */
import { describe, expect, it } from "vitest";
import type { TranscriptSegment } from "../worker/model/transcriptionEngine";
import { commitSegments, offsetSegments, overlapTail, withLeadIn } from "./rangeWindowing";

describe("offsetSegments", () => {
  it("turns window-local timestamps into global ones", () => {
    const local: TranscriptSegment[] = [
      { text: "a", startMs: 0, endMs: 500 },
      { text: "b", startMs: 500, endMs: 1500 },
    ];
    expect(offsetSegments(local, 600_000)).toEqual([
      { text: "a", startMs: 600_000, endMs: 600_500 },
      { text: "b", startMs: 600_500, endMs: 601_500 },
    ]);
  });

  it("leaves the input untouched", () => {
    const local: TranscriptSegment[] = [{ text: "a", startMs: 0, endMs: 500 }];
    offsetSegments(local, 1000);
    expect(local[0].startMs).toBe(0);
  });
});

describe("commitSegments", () => {
  it("keeps only segments whose midpoint is at or after the boundary", () => {
    const segments: TranscriptSegment[] = [
      { text: "already said", startMs: 0, endMs: 1000 }, // midpoint 500 < 2000 → dropped
      { text: "straddling", startMs: 1500, endMs: 3000 }, // midpoint 2250 ≥ 2000 → kept
      { text: "new", startMs: 3000, endMs: 4000 },
    ];
    const { blocks, committedUntilMs } = commitSegments(segments, 2000);

    expect(blocks.map((b) => b.text)).toEqual(["straddling", "new"]);
    expect(committedUntilMs).toBe(4000);
  });

  it("leaves the boundary untouched when nothing new was found", () => {
    const segments: TranscriptSegment[] = [{ text: "old", startMs: 0, endMs: 1000 }];
    expect(commitSegments(segments, 5000)).toEqual({
      blocks: [],
      committedUntilMs: 5000,
      deferred: [],
    });
  });

  it("never moves the boundary backwards", () => {
    const segments: TranscriptSegment[] = [{ text: "short", startMs: 4900, endMs: 4950 }];
    // Midpoint 4925 ≥ 4000, so it is kept, but its end is before the running
    // maximum would ever be — the boundary must not regress.
    const { committedUntilMs } = commitSegments(segments, 4000);
    expect(committedUntilMs).toBeGreaterThanOrEqual(4000);
  });

  it("returns an empty deferred list, always, when no options are given", () => {
    const segments: TranscriptSegment[] = [
      { text: "reaches the buffer end", startMs: 599_000, endMs: 600_000 },
    ];
    const { deferred } = commitSegments(segments, 0);
    expect(deferred).toEqual([]);
  });
});

describe("commitSegments: defer window (plan 011 Block C)", () => {
  it("withholds a segment that reaches the cut and starts within the lead-in window, without advancing committedUntilMs", () => {
    const segments: TranscriptSegment[] = [
      { text: "complete", startMs: 0, endMs: 500 },
      // Reaches the buffer's own end (600_000) — the shape a sentence cut in
      // half by the range boundary produces — and starts inside the 2 s
      // stretch [598_000, 600_000) the next buffer will re-hear as lead-in,
      // so it is recoverable rather than lost by withholding it.
      { text: "truncated", startMs: 599_000, endMs: 600_000 },
    ];
    const { blocks, committedUntilMs, deferred } = commitSegments(segments, 0, {
      cutMs: 600_000,
      leadInStartMs: 598_000,
    });

    expect(blocks).toEqual([{ text: "complete", startMs: 0, endMs: 500 }]);
    expect(deferred).toEqual([{ text: "truncated", startMs: 599_000, endMs: 600_000 }]);
    // Only 'complete' advanced the boundary — the withheld segment must not,
    // or a caller that discards it (Block C's contiguous-range case) would
    // leave a permanent hole instead of a clean re-transcription.
    expect(committedUntilMs).toBe(500);
  });

  it("still emits a segment that reaches the cut but starts before the lead-in window — withholding it would lose the part outside the next lead-in", () => {
    const segments: TranscriptSegment[] = [
      // Starts well before leadInStartMs: the next buffer's lead-in would
      // only cover the tail of this segment, so withholding the whole thing
      // would strand its earlier part with no buffer that ever transcribes
      // it. Emitting now, truncated or not, is the safer outcome.
      { text: "starts too early to fully recover", startMs: 590_000, endMs: 600_500 },
    ];
    const { blocks, deferred, committedUntilMs } = commitSegments(segments, 0, {
      cutMs: 600_000,
      leadInStartMs: 598_000,
    });

    expect(blocks).toEqual([
      { text: "starts too early to fully recover", startMs: 590_000, endMs: 600_500 },
    ]);
    expect(deferred).toEqual([]);
    expect(committedUntilMs).toBe(600_500);
  });

  it("behaves byte-for-byte as without Block C when no options are given, even for a segment that would otherwise defer", () => {
    const segments: TranscriptSegment[] = [
      { text: "reaches the very end of the buffer", startMs: 599_000, endMs: 600_000 },
    ];
    const { blocks, committedUntilMs, deferred } = commitSegments(segments, 0);

    expect(blocks).toEqual([
      { text: "reaches the very end of the buffer", startMs: 599_000, endMs: 600_000 },
    ]);
    expect(committedUntilMs).toBe(600_000);
    expect(deferred).toEqual([]);
  });
});

describe("overlapTail", () => {
  const RATE = 16_000;

  it("returns the trailing overlapMs worth of samples", () => {
    const pcm = new Float32Array(10 * RATE);
    pcm[10 * RATE - 1] = 0.5;
    const tail = overlapTail(pcm, 2000, RATE);

    expect(tail.length).toBe(2 * RATE);
    expect(tail[tail.length - 1]).toBe(0.5);
  });

  it("returns a buffer of its own, so the range it came from can be released", () => {
    const pcm = new Float32Array(10 * RATE);
    const tail = overlapTail(pcm, 2000, RATE);

    expect(tail.buffer).not.toBe(pcm.buffer);
    expect(tail.byteLength).toBe(tail.buffer.byteLength);
  });

  it("never asks for more than the range has", () => {
    const pcm = new Float32Array(RATE); // 1 s
    expect(overlapTail(pcm, 5000, RATE).length).toBe(RATE);
  });

  it("is empty for an empty range or a zero overlap", () => {
    expect(overlapTail(new Float32Array(0), 2000, RATE).length).toBe(0);
    expect(overlapTail(new Float32Array(RATE), 0, RATE).length).toBe(0);
  });
});

describe("withLeadIn", () => {
  it("prepends the tail without touching either input", () => {
    const tail = new Float32Array([1, 2]);
    const pcm = new Float32Array([3, 4, 5]);
    const joined = withLeadIn(tail, pcm);

    expect([...joined]).toEqual([1, 2, 3, 4, 5]);
    expect([...tail]).toEqual([1, 2]);
    expect([...pcm]).toEqual([3, 4, 5]);
  });

  it("hands back the range itself when there is no lead-in — no needless copy", () => {
    const pcm = new Float32Array([1, 2, 3]);
    expect(withLeadIn(new Float32Array(0), pcm)).toBe(pcm);
  });
});
