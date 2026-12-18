// Reality boundary: `AudioContext`/`AudioWorkletNode`/`MediaStream` don't exist
// under Vitest's default `node` environment — every fake in `liveCapture.harness.ts` implements
// exactly the narrow structural interface `liveCapture.ts` depends on
// (`LiveCaptureAudioContextLike`, `WorkletNodeLike`), mirroring
// `mixStreams.test.ts`'s fake-`AudioContextLike` pattern one layer up (this
// module composes `connectMixedSources` on top of the worklet/feed/teardown
// logic under test here). A real Web-Audio graph stays the plan's documented
// manual milestone.
import { describe, expect, it, vi } from "vitest";
import { type LiveCaptureDeps, RING_BUFFER_CAPACITY_SAMPLES } from "./liveCapture";
import { fakeStream, makeHarness, micWatchHarness } from "./liveCapture.harness";

describe("LiveCapture (U6: the live audio-capture graph behind one seam)", () => {
  it("feeds onPcm at the feed cadence with the ring buffer contents, draining it", async () => {
    const { worklet, intervalHandlers, capture } = makeHarness();
    const { stream: mic } = fakeStream("mic");
    const onPcm = vi.fn();

    await capture.start({ mic, onPcm });
    expect(intervalHandlers).toHaveLength(1); // the feed interval is armed

    worklet.post({ pcm: new Float32Array([1, 2, 3]), rms: 0.1 });
    worklet.post({ pcm: new Float32Array([4, 5]), rms: 0.2 });

    intervalHandlers[0](); // simulate one feed tick

    expect(onPcm).toHaveBeenCalledTimes(1);
    expect(onPcm.mock.calls[0][0]).toEqual(new Float32Array([1, 2, 3, 4, 5]));

    // A tick with nothing newly written drains to an empty read and must not
    // call onPcm again (mirrors the pre-U6 `if (chunk.length === 0) return`).
    intervalHandlers[0]();
    expect(onPcm).toHaveBeenCalledTimes(1);
  });

  it("getLevel reflects the last posted rms; 0 before start and after stop", async () => {
    const { worklet, capture } = makeHarness();
    const { stream: mic } = fakeStream("mic");

    expect(capture.getLevel()).toBe(0);

    await capture.start({ mic });
    worklet.post({ pcm: new Float32Array(0), rms: 0.42 });
    expect(capture.getLevel()).toBe(0.42);

    capture.stop();
    expect(capture.getLevel()).toBe(0);
  });
});

describe("LiveCapture (U6: the live audio-capture graph behind one seam)", () => {
  // Owner feedback (2026-07-27, a half-lost meeting): the mic branch alone,
  // because the VU meter shows it summed with the remote side.
  describe("mic-silence watch (onMicSilence)", () => {
    it("reports once when the mic branch stayed silent past the grace window", async () => {
      const { ctx, intervalHandlers, capture, advance } = micWatchHarness();
      const { stream: mic } = fakeStream("mic");
      const { stream: system } = fakeStream("system");
      const onMicSilence = vi.fn();

      await capture.start({ mic, system, onMicSilence });
      // The monitor hangs off the MIC source only — never the system source.
      expect(ctx.createdSources[0].connectedTo).toContain(ctx.lastAnalyser);
      expect(ctx.createdSources[1].connectedTo).not.toContain(ctx.lastAnalyser);

      intervalHandlers[0](); // inside the grace window: silence is not yet news
      expect(onMicSilence).not.toHaveBeenCalled();

      advance(8_000);
      intervalHandlers[0]();
      expect(onMicSilence).toHaveBeenCalledTimes(1);

      // Terminal: the watch stopped sampling, so a later tick can't repeat it.
      intervalHandlers[0]();
      expect(onMicSilence).toHaveBeenCalledTimes(1);
    });

    it("never reports once the mic delivered signal, however long the meeting runs", async () => {
      const { ctx, intervalHandlers, capture, advance } = micWatchHarness();
      const { stream: mic } = fakeStream("mic");
      const onMicSilence = vi.fn();

      await capture.start({ mic, onMicSilence });
      ctx.lastAnalyser!.samples = new Float32Array([0, 0.2, 0, -0.1]); // someone spoke
      intervalHandlers[0]();

      ctx.lastAnalyser!.samples = new Float32Array(4); // and then went quiet for a while
      advance(60_000);
      intervalHandlers[0]();

      expect(onMicSilence).not.toHaveBeenCalled();
    });
  });
});

describe("LiveCapture (U6: the live audio-capture graph behind one seam)", () => {
  describe("mic-silence watch (onMicSilence)", () => {
    it("treats a floor below the threshold as silence (a dead device, not a quiet room)", async () => {
      const { ctx, intervalHandlers, capture, advance } = micWatchHarness();
      const { stream: mic } = fakeStream("mic");
      const onMicSilence = vi.fn();

      await capture.start({ mic, onMicSilence });
      ctx.lastAnalyser!.samples = new Float32Array([0.001, -0.002, 0.003, 0]);

      advance(8_000);
      intervalHandlers[0]();
      expect(onMicSilence).toHaveBeenCalledTimes(1);
    });

    it("builds no monitor and arms no watch when nobody asked (Local Recording)", async () => {
      const { ctx, intervalHandlers, capture } = makeHarness();
      const { stream: mic } = fakeStream("mic");

      await capture.start({ mic }); // no onPcm, no onMicSilence

      expect(ctx.lastAnalyser).toBeNull();
      expect(intervalHandlers).toHaveLength(0);
    });

    it("stop() disconnects the monitor and disarms the watch", async () => {
      const { ctx, clearedIds, capture } = micWatchHarness();
      const { stream: mic } = fakeStream("mic");

      await capture.start({ mic, onMicSilence: vi.fn() });
      const monitor = ctx.lastAnalyser!;
      capture.stop();

      expect(monitor.disconnected).toBe(true);
      expect(clearedIds).toContain(1); // the watch interval's fake id
    });
  });

  it("getLevel is a stable reference across the instance lifetime", () => {
    const { capture } = makeHarness();
    const ref1 = capture.getLevel;
    const ref2 = capture.getLevel;
    expect(ref1).toBe(ref2);
  });
});

describe("LiveCapture (U6: the live audio-capture graph behind one seam)", () => {
  it("stop() disconnects the mix sources, stops BOTH mic+system tracks, clears the interval, closes the context — idempotently", async () => {
    const { ctx, intervalHandlers, clearedIds, capture } = makeHarness();
    const { stream: mic, track: micTrack } = fakeStream("mic");
    const { stream: system, track: systemTrack } = fakeStream("system");
    const onPcm = vi.fn();

    await capture.start({ mic, system, onPcm });
    expect(ctx.createdSources).toHaveLength(2); // mic + system wired

    capture.stop();

    expect(ctx.createdSources.every((s) => s.disconnected)).toBe(true);
    expect(micTrack.stopped).toBe(true);
    expect(systemTrack.stopped).toBe(true);
    expect(clearedIds).toEqual(intervalHandlers.map((_, i) => i + 1));
    expect(ctx.closed).toBe(true);
    expect(capture.recordStream).toBeNull();

    // Idempotent: a second stop() must not throw or double-stop anything oddly.
    expect(() => capture.stop()).not.toThrow();
  });

  it("a failed start() (addModule rejects) leaves nothing half-open", async () => {
    const failingDeps: Partial<LiveCaptureDeps> = {
      loadWorkletModule: () => Promise.reject(new Error("addModule failed")),
    };
    const { ctx, intervalHandlers, capture } = makeHarness(failingDeps);
    const { stream: mic, track: micTrack } = fakeStream("mic");
    const { stream: system, track: systemTrack } = fakeStream("system");

    await expect(capture.start({ mic, system })).rejects.toThrow("addModule failed");

    expect(micTrack.stopped).toBe(true);
    expect(systemTrack.stopped).toBe(true);
    expect(ctx.closed).toBe(true);
    expect(ctx.createdSources).toHaveLength(0); // never reached connectMixedSources
    expect(intervalHandlers).toHaveLength(0); // never armed
    expect(capture.recordStream).toBeNull();
    expect(capture.getLevel()).toBe(0);
  });
});

describe("LiveCapture (U6: the live audio-capture graph behind one seam)", () => {
  it("meeting-shape (no onPcm): no feed interval runs, RMS still updates getLevel, recordStream is the destination stream", async () => {
    const { ctx, worklet, intervalHandlers, capture } = makeHarness();
    const { stream: mic } = fakeStream("mic");
    const { stream: system } = fakeStream("system");

    await capture.start({ mic, system }); // no onPcm — the meeting shape

    expect(intervalHandlers).toHaveLength(0);
    expect(capture.recordStream).toBe(ctx.destinationStream);

    worklet.post({ pcm: new Float32Array([9, 9]), rms: 0.7 });
    expect(capture.getLevel()).toBe(0.7);
  });

  it("ring buffer capacity matches the exported RING_BUFFER_CAPACITY_SAMPLES constant (5s @ 16kHz)", () => {
    expect(RING_BUFFER_CAPACITY_SAMPLES).toBe(16_000 * 5);
  });
});

// A track the browser ends mid-recording (sharing stopped, headset switched, permission revoked) used
// to leave the Recording running on in silence. It is reported, and the capture keeps what it has.
describe("LiveCapture: an audio source that ends during the recording (onSourceEnded)", () => {
  it.each([
    ["mic", "microphone"],
    ["system", "systemAudio"],
  ] as const)(
    "the %s track ending is reported once as %s, and the capture runs on",
    async (ended, source) => {
      const { ctx, capture } = makeHarness();
      const tracks = { mic: fakeStream("mic"), system: fakeStream("system") };
      const other = ended === "mic" ? tracks.system : tracks.mic;
      const onSourceEnded = vi.fn();

      await capture.start({ mic: tracks.mic.stream, system: tracks.system.stream, onSourceEnded });
      tracks[ended].track.end();

      expect(onSourceEnded.mock.calls).toEqual([[source]]);
      expect(ctx.closed).toBe(false);
      expect(other.track.stopped).toBe(false);
      expect(capture.recordStream).toBe(ctx.destinationStream);
    },
  );

  it("a regular stop() reports nothing, not even for an `ended` that arrives after it", async () => {
    const { capture } = makeHarness();
    const mic = fakeStream("mic");
    const system = fakeStream("system");
    const onSourceEnded = vi.fn();

    await capture.start({ mic: mic.stream, system: system.stream, onSourceEnded });
    capture.stop();
    mic.track.end();
    system.track.end();

    expect(onSourceEnded).not.toHaveBeenCalled();
  });
});
