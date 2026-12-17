/**
 * U4 (refactor plan 002) — tests for the pseudo-live block driver. Everything
 * here is exercised headlessly against injected fakes (`transcribe`,
 * `emitBlock`, `setIntervalImpl`): the fake `setIntervalImpl` captures the
 * SAME callback `LiveBlockDriver.start()` schedules (mirroring
 * `recordingCoordinator.test.ts`'s heartbeat-capture pattern), so a test
 * "fires a tick" by calling that captured function directly and can `await`
 * it to deterministically observe one full transcribe->commit->emit->prune
 * cycle — no real timers, no GPU, no worker (see `liveBlockDriver.ts`'s
 * header comment for the reality boundary).
 */
import { describe, expect, it } from "vitest";
import type { TranscriptSegment } from "../worker/model/transcriptionEngine";
import { commitSegments, offsetSegments, pruneBuffer } from "./liveBlockDriver";
import {
  makeHarness,
  makePcm,
  makeSegmentingTranscribe,
  scriptedTranscribe,
} from "./liveBlockDriver.harness";

// --- Pure helpers ------------------------------------------------------------

describe("offsetSegments", () => {
  it("adds windowStartMs to every segment start/end, preserving order and text", () => {
    const local: TranscriptSegment[] = [
      { text: "a", startMs: 0, endMs: 500 },
      { text: "b", startMs: 500, endMs: 900 },
    ];

    expect(offsetSegments(local, 3000)).toEqual([
      { text: "a", startMs: 3000, endMs: 3500 },
      { text: "b", startMs: 3500, endMs: 3900 },
    ]);
  });

  it("returns [] for an empty input, unchanged", () => {
    expect(offsetSegments([], 1000)).toEqual([]);
  });

  it("is a no-op offset for windowStartMs = 0", () => {
    const local: TranscriptSegment[] = [{ text: "a", startMs: 10, endMs: 20 }];
    expect(offsetSegments(local, 0)).toEqual(local);
  });
});

describe("commitSegments", () => {
  it("keeps everything and advances to the max endMs when the whole window is new", () => {
    const global: TranscriptSegment[] = [
      { text: "a", startMs: 1000, endMs: 1500 },
      { text: "b", startMs: 1500, endMs: 2200 },
    ];

    const result = commitSegments(global, 0);

    expect(result.blocks).toEqual([
      { text: "a", startMs: 1000, endMs: 1500 },
      { text: "b", startMs: 1500, endMs: 2200 },
    ]);
    expect(result.committedUntilMs).toBe(2200);
  });

  it("drops every segment whose midpoint falls before committedUntilMs and leaves the boundary unchanged", () => {
    const global: TranscriptSegment[] = [
      { text: "old1", startMs: 0, endMs: 400 }, // midpoint 200 < 1000
      { text: "old2", startMs: 400, endMs: 900 }, // midpoint 650 < 1000
    ];

    const result = commitSegments(global, 1000);

    expect(result.blocks).toEqual([]);
    expect(result.committedUntilMs).toBe(1000); // unchanged: nothing kept to advance past
  });

  it("keeps a segment whose midpoint lands exactly on committedUntilMs (boundary is inclusive)", () => {
    const global: TranscriptSegment[] = [{ text: "edge", startMs: 900, endMs: 1100 }]; // midpoint exactly 1000

    const result = commitSegments(global, 1000);

    expect(result.blocks).toEqual([{ text: "edge", startMs: 900, endMs: 1100 }]);
    expect(result.committedUntilMs).toBe(1100);
  });

  it("partially dedups: drops the overlap-region segment, keeps the new one, advances only to the kept max", () => {
    const global: TranscriptSegment[] = [
      { text: "duplicate-of-earlier", startMs: 500, endMs: 1000 }, // midpoint 750 < 1000 -> drop
      { text: "new", startMs: 1000, endMs: 1500 }, // midpoint 1250 >= 1000 -> keep
    ];

    const result = commitSegments(global, 1000);

    expect(result.blocks).toEqual([{ text: "new", startMs: 1000, endMs: 1500 }]);
    expect(result.committedUntilMs).toBe(1500);
  });

  it("returns [] and an unchanged boundary for empty input", () => {
    const result = commitSegments([], 4200);
    expect(result.blocks).toEqual([]);
    expect(result.committedUntilMs).toBe(4200);
  });
});

describe("pruneBuffer", () => {
  it("returns the buffer unchanged when keepFromMs is at/before bufferStartMs", () => {
    const pcm = makePcm(1000);
    expect(pruneBuffer(pcm, 1000, 500, 1000)).toEqual({ pcm, bufferStartMs: 1000 });
    expect(pruneBuffer(pcm, 1000, 1000, 1000)).toEqual({ pcm, bufferStartMs: 1000 });
  });

  it("drops exactly the leading samples older than keepFromMs and advances bufferStartMs to keepFromMs", () => {
    const pcm = makePcm(5000); // 5000 samples at rate 1000 == 5000ms
    const result = pruneBuffer(pcm, 0, 2000, 1000);

    expect(result.bufferStartMs).toBe(2000);
    expect(result.pcm.length).toBe(3000);
    expect(result.pcm).toEqual(pcm.slice(2000));
  });

  it("clamps the drop to the whole buffer when keepFromMs is past the end of the buffer", () => {
    const pcm = makePcm(1000); // 1000ms of content starting at bufferStartMs=0
    const result = pruneBuffer(pcm, 0, 5000, 1000); // asked to keep from far beyond what exists

    expect(result.pcm.length).toBe(0);
    expect(result.bufferStartMs).toBe(5000);
  });

  it("respects a non-1000 sample rate in the ms<->sample conversion", () => {
    const pcm = makePcm(16000); // 1s at 16kHz
    const result = pruneBuffer(pcm, 0, 500, 16000); // drop the first 500ms

    expect(result.pcm.length).toBe(8000);
    expect(result.bufferStartMs).toBe(500);
  });
});

// --- LiveBlockDriver integration (pure logic, fake timers/transcribe) --------

describe("LiveBlockDriver window coverage", () => {
  it("covers accumulated audio across ticks with no gap and no overlap in emitted blocks", async () => {
    const { driver, ticks, blocks } = makeHarness({
      windowMs: 2000,
      overlapMs: 500,
      sampleRate: 1000, // 1 sample == 1ms, for easy hand-verified arithmetic
      transcribe: makeSegmentingTranscribe(500),
    });

    driver.start();
    driver.pushAudio(makePcm(2000));
    await ticks[0]();
    driver.pushAudio(makePcm(2000));
    await ticks[0]();

    expect(blocks.length).toBeGreaterThan(0);
    expect(blocks[0].startMs).toBe(0);
    for (let i = 1; i < blocks.length; i++) {
      // No gap AND no overlap: the next block starts exactly where the last one ended.
      expect(blocks[i].startMs).toBe(blocks[i - 1].endMs);
    }
    expect(blocks[blocks.length - 1].endMs).toBe(4000);
  });
});

describe("LiveBlockDriver overlap dedup", () => {
  it("emits a boundary segment re-transcribed in the next (overlapping) window exactly once", async () => {
    const { driver, ticks, blocks } = makeHarness({
      windowMs: 1000,
      overlapMs: 500,
      sampleRate: 1000,
      transcribe: scriptedTranscribe([
        // Window 1 (local, windowStartMs=0): "B" is cut right at the window edge.
        [
          { text: "A", startMs: 0, endMs: 400 },
          { text: "B", startMs: 400, endMs: 1000 },
        ],
        // Window 2 (local, windowStartMs=500 after overlap-pruning): re-transcribes
        // the same audio "B" covered (now local [0,500], global [500,1000]) as "B2",
        // plus genuinely new content "C".
        [
          { text: "B2", startMs: 0, endMs: 500 },
          { text: "C", startMs: 500, endMs: 1000 },
        ],
      ]),
    });

    driver.start();
    driver.pushAudio(makePcm(1000));
    await ticks[0]();
    driver.pushAudio(makePcm(500));
    await ticks[0]();

    expect(blocks.map((b) => b.text)).toEqual(["A", "B", "C"]);
    expect(blocks.some((b) => b.text === "B2")).toBe(false);
    expect(blocks[2]).toEqual({ text: "C", startMs: 1000, endMs: 1500 });
  });
});

describe("LiveBlockDriver timestamp offset + monotonicity", () => {
  it("computes block timestamps as windowStartMs + local timestamp and keeps them monotonic across ticks", async () => {
    const { driver, ticks, blocks } = makeHarness({
      windowMs: 1500,
      overlapMs: 500,
      sampleRate: 1000,
      transcribe: makeSegmentingTranscribe(750),
    });

    driver.start();
    driver.pushAudio(makePcm(1500));
    await ticks[0]();
    driver.pushAudio(makePcm(1500));
    await ticks[0]();
    driver.pushAudio(makePcm(1500));
    await ticks[0]();

    expect(blocks.length).toBeGreaterThan(0);
    // First window starts at windowStartMs=0, so local ts == global ts for the very first block.
    expect(blocks[0]).toEqual({ text: "seg0-750", startMs: 0, endMs: 750 });
    for (let i = 1; i < blocks.length; i++) {
      expect(blocks[i].startMs).toBeGreaterThanOrEqual(blocks[i - 1].startMs);
    }
  });
});
