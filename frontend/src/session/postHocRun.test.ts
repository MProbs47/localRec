/** Tests for the single range loop (plan 011, KTD13); every boundary is a fake. */
import { describe, expect, it, vi } from "vitest";
import type { PcmRange, PcmRangeSource } from "../audio/pcmRangeSource";
import type { TranscriptSegment } from "../worker/model/transcriptionEngine";
import type { ImportPhase } from "./importPipeline";
import { postHocRun } from "./postHocRun";
import { deps, type Event, FILE, fakeCoordinator, fakeSource, RATE } from "./postHocRun.harness";
import type { FinalSegment } from "./recordingCoordinator";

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

    // Ranges 1 and 2 carry the previous range's 2 s tail as lead-in, hence 2 s before their own start.
    expect(seen.map((s) => s.startMs)).toEqual([0, 8_000, 18_000]);
    const handleFinal = coordinator.handleFinal as ReturnType<typeof vi.fn>;
    expect(handleFinal.mock.calls.map((call) => call[0])).toEqual(seen);
  });
});

// Block C's C1(c): the last range's withheld segment only gets out via `flush()` after the whole loop,
// so Block B's early `break` cannot skip it.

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

    expect(seen).toEqual([{ text: "cut off at the very end", startMs: 9000, endMs: 10_000 }]);
    expect(coordinator.handleFinal).toHaveBeenCalledWith(seen[0]);
  });

  // The loop's `break` only fires on a speakers-only pass; `transcriber?.flush()` must be a no-op there.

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

    expect(pulls).toEqual([0]);
  });
});
