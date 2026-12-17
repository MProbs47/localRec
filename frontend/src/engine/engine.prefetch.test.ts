import { describe, expect, it } from "vitest";
import { createDiagnosticsJournal } from "../diagnostics/journal";
import { buildEngine, fakeDiarizationApi, fakeTranscriptionApi } from "./engine.harness";

/** Drains enough microtask turns for load()'s `.then` and the prefetch it kicks off. */
const drain = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

/**
 * Closing the airplane-mode hole: the diarization models used to arrive only
 * on the first "detect speakers" press, so a user who went offline right after
 * the Whisper download hit a raw network error with no hint that one moment
 * online would fix it. These lock in that the prefetch happens — and, just as
 * importantly, that it can never hold the app hostage (SD-3).
 */
describe("Engine diarization model prefetch", () => {
  it("fetches the diarization models once transcription is ready", async () => {
    const { engine, diarizationApi } = buildEngine();
    engine.load();
    await drain();

    expect(engine.getSnapshot().status).toBe("ready");
    expect(diarizationApi.initialize).toHaveBeenCalledTimes(1);
  });

  it("does not touch them before the download finishes", async () => {
    const transcriptionApi = fakeTranscriptionApi();
    let release: (() => void) | undefined;
    transcriptionApi.initialize.mockImplementation(
      () => new Promise<void>((r) => (release = () => r())),
    );
    const { engine, diarizationApi } = buildEngine({ transcriptionApi });

    engine.load();
    await drain();
    expect(engine.getSnapshot().status).toBe("downloading");
    expect(diarizationApi.initialize).not.toHaveBeenCalled();

    release?.();
    await drain();
    expect(diarizationApi.initialize).toHaveBeenCalledTimes(1);
  });

  it("reports ready without waiting for the prefetch to finish", async () => {
    const diarizationApi = fakeDiarizationApi();
    diarizationApi.initialize.mockImplementation(() => new Promise<void>(() => {})); // never settles
    const { engine } = buildEngine({ diarizationApi });

    engine.load();
    await drain();

    // The whole point: an optional 40 MB must not stand between the user and
    // a working record button.
    expect(engine.getSnapshot().status).toBe("ready");
  });

  it("stays ready when the prefetch fails, and says so without throwing", async () => {
    const diarizationApi = fakeDiarizationApi();
    diarizationApi.initialize.mockRejectedValue(new Error("offline"));
    const journal = createDiagnosticsJournal({ now: () => 0 });
    const { engine } = buildEngine({ diarizationApi, journal });

    engine.load();
    await drain();

    expect(engine.getSnapshot()).toEqual({ status: "ready", progress: 0, error: null });
    expect(journal.entries()).toEqual([
      { code: "MODEL_PREFETCH_FAILED", detail: "offline", offsetMs: 0 },
    ]);
  });
});

describe("Engine diarization model prefetch", () => {
  it("does not prefetch when the download itself failed", async () => {
    const transcriptionApi = fakeTranscriptionApi();
    transcriptionApi.initialize.mockRejectedValue(new Error("nope"));
    const { engine, diarizationApi } = buildEngine({ transcriptionApi });

    engine.load();
    await drain();

    expect(engine.getSnapshot().status).toBe("failed");
    expect(diarizationApi.initialize).not.toHaveBeenCalled();
  });

  it("prefetches at most once, even across a retried load()", async () => {
    const { engine, diarizationApi } = buildEngine();
    engine.load();
    await drain();
    engine.load(); // idempotent no-op while ready — must not stack a second download
    await drain();

    expect(diarizationApi.initialize).toHaveBeenCalledTimes(1);
  });

  it("leaves the lazy diarizer() handle intact — the prefetch reuses it, never a second worker", async () => {
    const { engine, diarizationWorker } = buildEngine();
    engine.load();
    await drain();

    engine.dispose();
    expect(diarizationWorker.terminate).toHaveBeenCalledTimes(1);
  });
});

describe("Engine diarization worker: failure paths around the prefetch and the handle", () => {
  it("a failed prefetch leaves the lazy path to report the error: status stays ready, a later initialize() hits the remote again", async () => {
    const diarizationApi = fakeDiarizationApi();
    diarizationApi.initialize.mockRejectedValueOnce(new Error("offline"));
    const { engine } = buildEngine({ diarizationApi });

    engine.load();
    await drain();
    expect(engine.getSnapshot()).toEqual({ status: "ready", progress: 0, error: null });

    diarizationApi.initialize.mockRejectedValueOnce(new Error("still offline"));
    await expect(engine.diarizer().initialize(() => {})).rejects.toThrow("still offline");
    expect(diarizationApi.initialize).toHaveBeenCalledTimes(2);
    expect(engine.getSnapshot().status).toBe("ready");
  });

  it("does not prefetch a second time when a later load() reaches ready again after a crash", async () => {
    const { engine, transcriptionWorker, diarizationApi } = buildEngine();

    engine.load();
    await drain();
    transcriptionWorker.crash("died");
    expect(engine.getSnapshot().status).toBe("failed");

    engine.load();
    await drain();

    expect(engine.getSnapshot().status).toBe("ready");
    expect(diarizationApi.initialize).toHaveBeenCalledTimes(1);
  });
});

describe("Engine diarization worker: crash message fallback and a stale handle after dispose()", () => {
  it("rejects an in-flight step with the generic crash message when the error event carries none", async () => {
    const diarizationApi = fakeDiarizationApi();
    diarizationApi.segmentAndEmbedRange.mockImplementation(() => new Promise(() => {}));
    const { engine, diarizationWorker } = buildEngine({
      diarizationApi,
      diarizationWatchdogMs: 60_000,
    });

    const pending = engine.diarizer().segmentAndEmbedRange("run-1", new Float32Array(4), 0);
    diarizationWorker.crash();

    await expect(pending).rejects.toThrow("diarization worker crashed");
  });

  it("a stall on a handle kept past dispose() fails the step without terminating the disposed worker again", async () => {
    const diarizationApi = fakeDiarizationApi();
    diarizationApi.segmentAndEmbedRange.mockImplementation(() => new Promise(() => {}));
    const { engine, diarizationWorkers } = buildEngine({
      diarizationApi,
      diarizationWatchdogMs: 20,
    });
    const staleHandle = engine.diarizer();
    engine.dispose();

    await expect(
      staleHandle.segmentAndEmbedRange("run-1", new Float32Array(4), 0),
    ).rejects.toThrow();

    expect(diarizationWorkers[0].terminate).toHaveBeenCalledTimes(1);
    engine.diarizer();
    expect(diarizationWorkers).toHaveLength(2);
  });
});

describe("Engine diarization model prefetch: progress", () => {
  it("swallows the prefetch's progress ticks — the snapshot never moves for them", async () => {
    const diarizationApi = fakeDiarizationApi();
    diarizationApi.initialize.mockImplementation(async (onProgress: (fraction: number) => void) => {
      onProgress(0.5);
    });
    const { engine } = buildEngine({ diarizationApi });

    engine.load();
    for (let i = 0; i < 5; i++) await Promise.resolve();

    expect(diarizationApi.initialize).toHaveBeenCalledTimes(1);
    expect(engine.getSnapshot()).toEqual({ status: "ready", progress: 0, error: null });
  });
});
