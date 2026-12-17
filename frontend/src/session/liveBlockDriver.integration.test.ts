import { describe, expect, it } from "vitest";
import type { TranscriptSegment } from "../worker/model/transcriptionEngine";
import { LiveBlockDriver } from "./liveBlockDriver";
import { makeHarness, makePcm } from "./liveBlockDriver.harness";
import type { FinalSegment } from "./recordingCoordinator";

describe("LiveBlockDriver short run / final flush", () => {
  it("does not transcribe on a regular tick before a full window has accumulated", async () => {
    const { driver, ticks, blocks, transcribeCalls } = makeHarness({
      windowMs: 5000,
      overlapMs: 1000,
      sampleRate: 1000,
      transcribe: async (pcm) => [{ text: "short", startMs: 0, endMs: pcm.length }],
    });

    driver.start();
    driver.pushAudio(makePcm(1200)); // well under windowMs
    await ticks[0]();

    expect(blocks).toEqual([]);
    expect(transcribeCalls).toEqual([]);
  });

  it("flushes trailing audio shorter than one window into exactly one block on stop()", async () => {
    const { driver, ticks, blocks } = makeHarness({
      windowMs: 5000,
      overlapMs: 1000,
      sampleRate: 1000,
      transcribe: async (pcm) => [{ text: "short", startMs: 0, endMs: pcm.length }],
    });

    driver.start();
    driver.pushAudio(makePcm(1200));
    await ticks[0](); // regular tick: too little audio, no-op (see test above)

    await driver.stop();

    expect(blocks).toEqual([{ text: "short", startMs: 0, endMs: 1200 }]);
  });

  it("is a no-op to stop() twice", async () => {
    const { driver } = makeHarness({ transcribe: async () => [] });
    driver.start();
    await driver.stop();
    await expect(driver.stop()).resolves.toBeUndefined();
  });
});

describe("LiveBlockDriver backpressure (RTF > 1)", () => {
  it("runs only one transcribe at a time and never drops audio pushed while one is in flight", async () => {
    let resolveCurrent: ((segments: TranscriptSegment[]) => void) | null = null;
    let transcribeCallCount = 0;
    const pcmLengths: number[] = [];
    const slowTranscribe = (pcm: Float32Array): Promise<TranscriptSegment[]> => {
      transcribeCallCount++;
      pcmLengths.push(pcm.length);
      return new Promise((resolve) => {
        resolveCurrent = resolve;
      });
    };

    const { driver, ticks, blocks } = makeHarness({
      windowMs: 1000,
      overlapMs: 0,
      sampleRate: 1000,
      transcribe: slowTranscribe,
    });

    driver.start();
    driver.pushAudio(makePcm(1000)); // exactly one window's worth

    // Fires the tick that starts the (never-resolving-yet) first transcribe.
    const firstTickPromise = ticks[0]();
    expect(transcribeCallCount).toBe(1);

    // Several more scheduler ticks fire while the first transcribe is still in
    // flight — natural backpressure means NONE of them should start a second
    // transcribe; they must all return immediately.
    await ticks[0]();
    await ticks[0]();
    await ticks[0]();
    expect(transcribeCallCount).toBe(1);

    // Audio arriving from the mic while the engine is busy must not be lost.
    driver.pushAudio(makePcm(2000));

    // Let the first transcribe finish.
    resolveCurrent!([{ text: "first", startMs: 0, endMs: 1000 }]);
    await firstTickPromise;

    expect(blocks).toEqual([{ text: "first", startMs: 0, endMs: 1000 }]);
    expect(transcribeCallCount).toBe(1);

    // The next tick must pick up exactly the audio pushed mid-flight — none
    // of it was dropped by the in-flight transcribe or the subsequent prune.
    const secondTickPromise = ticks[0]();
    expect(transcribeCallCount).toBe(2);
    expect(pcmLengths[1]).toBe(2000);

    resolveCurrent!([]); // unblock so the test doesn't hang on a dangling promise
    await secondTickPromise;
  });
});

describe("LiveBlockDriver durability & bounds (U4)", () => {
  it("surfaces a transcribe failure via onError and keeps ticking, not an unhandled rejection (#3)", async () => {
    const ticks: Array<() => unknown> = [];
    const emitted: FinalSegment[] = [];
    const errors: unknown[] = [];
    let call = 0;
    const driver = new LiveBlockDriver({
      transcribe: async () => {
        call++;
        if (call === 1) throw new Error("engine exploded");
        return [{ text: "RECOVERED", startMs: 0, endMs: 50 }];
      },
      emitBlock: (b) => emitted.push(b),
      onError: (e) => errors.push(e),
      sampleRate: 1000,
      windowMs: 100,
      overlapMs: 20,
      setIntervalImpl: (fn) => {
        ticks.push(fn);
        return ticks.length;
      },
      clearIntervalImpl: () => {},
    });

    driver.start();
    driver.pushAudio(makePcm(100));
    await ticks[0](); // must NOT reject — the failure is caught inside #runCycle
    expect(errors).toHaveLength(1);

    driver.pushAudio(makePcm(100));
    await ticks[0]();
    expect(emitted.map((b) => b.text)).toContain("RECOVERED"); // the driver kept working
  });
});

describe("LiveBlockDriver durability & bounds (U4)", () => {
  it("bounds the pending window under sustained silence — no commit ever prunes (#2)", async () => {
    const ticks: Array<() => unknown> = [];
    const windowLengths: number[] = [];
    const driver = new LiveBlockDriver({
      transcribe: async (pcm) => {
        windowLengths.push(pcm.length);
        return []; // silence: no segments, so the overlap-prune never advances
      },
      emitBlock: () => {},
      sampleRate: 1000,
      windowMs: 100,
      overlapMs: 20,
      maxBufferMs: 200, // hard cap under test
      setIntervalImpl: (fn) => {
        ticks.push(fn);
        return ticks.length;
      },
      clearIntervalImpl: () => {},
    });

    driver.start();
    for (let i = 0; i < 20; i++) {
      driver.pushAudio(makePcm(50)); // 1000ms of audio in total
      await ticks[0]();
    }

    // Without the cap the transcribed window grows unbounded (~1000 samples);
    // the cap holds every window handed to transcribe at or under maxBufferMs.
    expect(Math.max(...windowLengths)).toBeLessThanOrEqual(200);
  });
});
