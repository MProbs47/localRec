import { describe, expect, it, vi } from "vitest";
import { createDiagnosticsJournal } from "../diagnostics/journal";
import { buildEngine, fakeDiarizationApi, fakeTranscriptionApi } from "./engine.harness";

describe("Engine live control + stop-ordering invariant", () => {
  it("startLive forwards to the transcription api", () => {
    const { engine, transcriptionApi } = buildEngine();
    engine.startLive();
    expect(transcriptionApi.start).toHaveBeenCalledTimes(1);
  });

  it("feedAudio forwards the chunk (transfer is a no-op passthrough under fakes)", () => {
    const { engine, transcriptionApi } = buildEngine();
    const chunk = new Float32Array([1, 2, 3]);
    engine.feedAudio(chunk);
    expect(transcriptionApi.feedAudio).toHaveBeenCalledTimes(1);
    expect(transcriptionApi.feedAudio.mock.calls[0][0]).toBe(chunk);
  });

  it("feedAudio is a stable bound field (usable as a bare callback)", () => {
    const { engine, transcriptionApi } = buildEngine();
    const onPcm = engine.feedAudio; // detached, as `liveCapture.start({ onPcm: engine.feedAudio })` would use it
    const chunk = new Float32Array([9]);
    onPcm(chunk);
    expect(transcriptionApi.feedAudio).toHaveBeenCalledTimes(1);
  });

  it("stopLive resolves only AFTER a trailing final posted during the worker stop has been dispatched", async () => {
    const transcriptionApi = fakeTranscriptionApi();
    const order: string[] = [];
    let dispatchTrailing: (() => void) | null = null;

    transcriptionApi.stop.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          // Simulate the worker's real ordering: the trailing `final` is
          // posted on the raw channel BEFORE Comlink's own stop() resolves.
          dispatchTrailing = () => {
            order.push("dispatched-final");
            resolve();
          };
        }),
    );

    const { engine, transcriptionWorker } = buildEngine({ transcriptionApi });
    engine.onSegment(() => order.push("onSegment-callback"));

    const stopPromise = engine.stopLive().then(() => order.push("stopLive-resolved"));

    // Fire the trailing final on the raw channel, then let the stop() promise settle.
    transcriptionWorker.dispatch({ type: "final", text: "last", startMs: 0, endMs: 1 });
    dispatchTrailing!();

    await stopPromise;

    expect(order).toEqual(["onSegment-callback", "dispatched-final", "stopLive-resolved"]);
  });
});

describe("Engine live control + stop-ordering invariant", () => {
  it("transcribeFile forwards pcm + progress and returns the api result", async () => {
    const transcriptionApi = fakeTranscriptionApi();
    const segments = [{ text: "a", startMs: 0, endMs: 1 }];
    transcriptionApi.transcribeFile.mockResolvedValue(segments);
    const { engine } = buildEngine({ transcriptionApi });

    const onProgress = vi.fn();
    const pcm = new Float32Array([1, 2]);
    const result = await engine.transcribeFile(pcm, onProgress);

    expect(result).toBe(segments);
    expect(transcriptionApi.transcribeFile).toHaveBeenCalledTimes(1);
    expect(transcriptionApi.transcribeFile.mock.calls[0][0]).toBe(pcm);
    expect(typeof transcriptionApi.transcribeFile.mock.calls[0][1]).toBe("function");
  });

  it("transcribeFile without onProgress passes undefined", async () => {
    const transcriptionApi = fakeTranscriptionApi();
    const { engine } = buildEngine({ transcriptionApi });
    await engine.transcribeFile(new Float32Array([1]));
    expect(transcriptionApi.transcribeFile.mock.calls[0][1]).toBeUndefined();
  });

  /**
   * Finding #10a: `startLive`/`feedAudio` fired their Comlink call with a
   * bare `void` — a failed `start()` became an unhandled promise rejection,
   * and the engine looked alive (status untouched) while it was actually
   * hearing nothing.
   */
  it("(#10a) a rejecting startLive surfaces the failed status, instead of an unhandled rejection", async () => {
    const transcriptionApi = fakeTranscriptionApi();
    transcriptionApi.start.mockRejectedValueOnce(new Error("worker gone"));
    const { engine } = buildEngine({ transcriptionApi });

    engine.startLive();
    await Promise.resolve();
    await Promise.resolve(); // let the rejection's .catch() run

    expect(engine.getSnapshot()).toEqual({ status: "failed", progress: 0, error: "worker gone" });
  });

  /**
   * Finding #10a: `feedAudio` fires once per audio chunk, so — unlike
   * `startLive` — a rejection is logged rather than turned into a status
   * change, and capped at once per session so a wedged worker doesn't spam
   * the console once per chunk for the rest of the recording.
   */
  it("(#10a) a rejecting feedAudio is caught and logged at most once per live session", async () => {
    const transcriptionApi = fakeTranscriptionApi();
    transcriptionApi.feedAudio.mockRejectedValue(new Error("worker gone"));
    const journal = createDiagnosticsJournal({ now: () => 0 });
    const { engine } = buildEngine({ transcriptionApi, journal });

    engine.startLive();
    engine.feedAudio(new Float32Array([1]));
    engine.feedAudio(new Float32Array([2]));
    engine.feedAudio(new Float32Array([3]));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(journal.entries()).toEqual([
      { code: "PCM_CHUNK_REJECTED", detail: "worker gone", offsetMs: 0 },
    ]);
  });
});

describe("Engine diarizer()", () => {
  it("creates the diarization worker lazily, only on first call", () => {
    const { engine, diarizationWorker } = buildEngine();
    expect(diarizationWorker.terminate).not.toHaveBeenCalled(); // sanity: not disposed yet
    // Nothing created the diarization worker until diarizer() is called —
    // verified indirectly below via dispose()'s termination count.
    engine.diarizer();
    engine.dispose();
    expect(diarizationWorker.terminate).toHaveBeenCalledTimes(1);
  });

  it("returns the same handle on repeated calls", () => {
    const { engine } = buildEngine();
    const a = engine.diarizer();
    const b = engine.diarizer();
    expect(a).toBe(b);
  });

  it("initialize proxies the progress callback through to the remote", async () => {
    const diarizationApi = fakeDiarizationApi();
    const { engine } = buildEngine({ diarizationApi });
    const onProgress = vi.fn();
    await engine.diarizer().initialize(onProgress);
    expect(diarizationApi.initialize).toHaveBeenCalledTimes(1);
    expect(typeof diarizationApi.initialize.mock.calls[0][0]).toBe("function");
  });

  it("the ranged trio forwards each range and returns the clustered timeline", async () => {
    const diarizationApi = fakeDiarizationApi();
    const timeline = [{ startMs: 0, endMs: 1, speaker: 0 }];
    diarizationApi.finishDiarization.mockResolvedValue(timeline);
    const { engine } = buildEngine({ diarizationApi });
    const diarizer = engine.diarizer();

    await diarizer.beginRangedDiarization();
    const first = new Float32Array([1, 2, 3]);
    const second = new Float32Array([4, 5, 6]);
    await diarizer.segmentAndEmbedRange("run-1", first, 0);
    await diarizer.segmentAndEmbedRange("run-1", second, 600_000);

    const options = { clustering: { mode: "auto" as const, distanceThreshold: 0.7 } };
    expect(await diarizer.finishDiarization("run-1", options)).toBe(timeline);

    expect(diarizationApi.beginRangedDiarization).toHaveBeenCalledTimes(1);
    expect(diarizationApi.segmentAndEmbedRange.mock.calls.map((call) => call[2])).toEqual([
      0, 600_000,
    ]);
    expect(diarizationApi.finishDiarization.mock.calls[0][1]).toBe(options);
  });
});

describe("Engine diarizer()", () => {
  it("transfers each range to the diarization worker, as the transcription side does", async () => {
    const diarizationApi = fakeDiarizationApi();
    const { engine } = buildEngine({ diarizationApi });
    const pcm = new Float32Array([1, 2, 3]);

    await engine.diarizer().segmentAndEmbedRange("run-1", pcm, 0);

    // The worker takes ownership — which is exactly why `postHocRun` hands the
    // second consumer a copy rather than the original.
    expect(diarizationApi.segmentAndEmbedRange.mock.calls[0][1]).toBe(pcm);
  });
});

describe("Engine dispose()", () => {
  it("terminates the transcription worker unconditionally", () => {
    const { engine, transcriptionWorker } = buildEngine();
    engine.dispose();
    expect(transcriptionWorker.terminate).toHaveBeenCalledTimes(1);
    // Both listeners Engine attaches (`message` + `error`) come back off.
    expect(transcriptionWorker.removeEventListener.mock.calls.map(([type]) => type)).toEqual([
      "message",
      "error",
    ]);
  });

  it("does NOT terminate the diarization worker if diarizer() was never called", () => {
    const { engine, diarizationWorker } = buildEngine();
    engine.dispose();
    expect(diarizationWorker.terminate).not.toHaveBeenCalled();
  });

  it("terminates the diarization worker if diarizer() was called", () => {
    const { engine, diarizationWorker } = buildEngine();
    engine.diarizer();
    engine.dispose();
    expect(diarizationWorker.terminate).toHaveBeenCalledTimes(1);
  });
});
