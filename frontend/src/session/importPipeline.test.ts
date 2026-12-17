/** Tests for the per-range transcription step (plan 011, U3); every I/O boundary is an in-memory fake. */
import { describe, expect, it, vi } from "vitest";
import type { TranscriptSegment } from "../worker/model/transcriptionEngine";
import { createRangeTranscriber } from "./importPipeline";
import { RATE, range, recordingCoordinator } from "./importPipeline.harness";
import type { FinalSegment } from "./recordingCoordinator";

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
    // Range 1's 2 s lead-in hears range 0's "boundary" again, at 9–10 s global.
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
    expect(written[2]).toEqual({ text: "later", startMs: 10_000, endMs: 13_000 });
  });
});

describe("createRangeTranscriber: seam handling", () => {
  it("recovers a sentence the first range cut off entirely", async () => {
    const { coordinator, written } = recordingCoordinator();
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

  // Production `transcribeFile` transfers (detaches) the buffer; the overlap tail must not be read afterwards.
  // This fake transfers for real.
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
    // Two distinct calls: range 0 must not see a boundary-reaching segment (Block C would withhold it).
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
