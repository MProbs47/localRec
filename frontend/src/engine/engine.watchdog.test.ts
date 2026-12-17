import { describe, expect, it } from "vitest";
import { buildEngine, fakeDiarizationApi } from "./engine.harness";

// R20, "no phase waits forever": a crashed or deadlocked diarization worker must end the step.
describe("Engine: the diarization worker cannot hang forever (R20)", () => {
  it("rejects a step that never answers, instead of leaving it pending", async () => {
    const diarizationApi = fakeDiarizationApi();
    diarizationApi.segmentAndEmbedRange.mockImplementation(() => new Promise(() => {})); // never settles
    const { engine } = buildEngine({ diarizationApi, diarizationWatchdogMs: 20 });

    await expect(
      engine.diarizer().segmentAndEmbedRange("run-1", new Float32Array(4), 0),
    ).rejects.toThrow();
  });

  it("does not fire during a step that answers in time", async () => {
    const diarizationApi = fakeDiarizationApi();
    diarizationApi.segmentAndEmbedRange.mockImplementation(
      () => new Promise((resolve) => setTimeout(resolve, 5)),
    );
    const { engine } = buildEngine({ diarizationApi, diarizationWatchdogMs: 200 });
    const diarizer = engine.diarizer();

    // A watchdog that fires during normal work is worse than none.
    for (let i = 0; i < 5; i++) {
      await expect(
        diarizer.segmentAndEmbedRange("run-1", new Float32Array(4), i * 600_000),
      ).resolves.toBeUndefined();
    }
  });

  it("rejects every in-flight step when the worker dies outright", async () => {
    const diarizationApi = fakeDiarizationApi();
    diarizationApi.finishDiarization.mockImplementation(() => new Promise(() => {}));
    const { engine, diarizationWorker } = buildEngine({
      diarizationApi,
      diarizationWatchdogMs: 60_000,
    });

    const pending = engine
      .diarizer()
      .finishDiarization("run-1", { clustering: { mode: "auto", distanceThreshold: 0.5 } });
    diarizationWorker.crash("diarization worker died");

    await expect(pending).rejects.toThrow("diarization worker died");
  });

  it("rejects an in-flight step when the engine is disposed under it", async () => {
    const diarizationApi = fakeDiarizationApi();
    diarizationApi.segmentAndEmbedRange.mockImplementation(() => new Promise(() => {}));
    const { engine } = buildEngine({ diarizationApi, diarizationWatchdogMs: 60_000 });

    const pending = engine.diarizer().segmentAndEmbedRange("run-1", new Float32Array(4), 0);
    engine.dispose();

    await expect(pending).rejects.toThrow();
  });
});

describe("Engine: the diarization worker cannot hang forever (R20)", () => {
  // Finding #10b: dispose() used to fall through to the untranslated crash fallback message.
  it("(#10b) dispose rejects in-flight diarization callers with the localized workerRecreated message, not the generic crash-error fallback", async () => {
    const diarizationApi = fakeDiarizationApi();
    diarizationApi.segmentAndEmbedRange.mockImplementation(() => new Promise(() => {}));
    const { engine } = buildEngine({ diarizationApi, diarizationWatchdogMs: 60_000 });

    const pending = engine.diarizer().segmentAndEmbedRange("run-1", new Float32Array(4), 0);
    engine.dispose();

    await expect(pending).rejects.toThrow(
      "Die Sprechererkennung wurde nach einem Hänger neu gestartet — dieser Durchgang ist abgebrochen. Nochmals versuchen.",
    );
  });
});

// P1 follow-up on the R20 watchdog: the Comlink call is not cancellable, so a retry must never
// start a second inference on the same, still-computing worker.
describe("Engine: a diarization stall busies the worker and forces a fresh one (P1 follow-up)", () => {
  it("refuses a second run while a step is genuinely still in flight", async () => {
    const diarizationApi = fakeDiarizationApi();
    diarizationApi.segmentAndEmbedRange.mockImplementation(() => new Promise(() => {})); // still computing
    const { engine } = buildEngine({ diarizationApi, diarizationWatchdogMs: 60_000 });
    const diarizer = engine.diarizer();

    void diarizer.segmentAndEmbedRange("run-1", new Float32Array(4), 0);
    await Promise.resolve();

    // Never two inferences against one live ORT session.
    await expect(diarizer.beginRangedDiarization()).rejects.toThrow(/abgebrochenen Durchgang/);
  });

  it("terminates the wedged worker on a stall and builds a fresh one on the next diarizer() call", async () => {
    const diarizationApi = fakeDiarizationApi();
    diarizationApi.segmentAndEmbedRange.mockImplementation(() => new Promise(() => {})); // never settles
    const { engine, diarizationWorkers } = buildEngine({
      diarizationApi,
      diarizationWatchdogMs: 20,
    });

    await expect(
      engine.diarizer().segmentAndEmbedRange("run-1", new Float32Array(4), 0),
    ).rejects.toThrow();

    expect(diarizationWorkers).toHaveLength(1);
    expect(diarizationWorkers[0].terminate).toHaveBeenCalledTimes(1);

    engine.diarizer();
    expect(diarizationWorkers).toHaveLength(2);
    expect(diarizationWorkers[1]).not.toBe(diarizationWorkers[0]);
    expect(diarizationWorkers[1].terminate).not.toHaveBeenCalled();
  });
});

describe("Engine: a diarization stall busies the worker and forces a fresh one (P1 follow-up)", () => {
  // Terminating the worker makes a retry safe: the busy flag must clear, or one stall would
  // refuse speaker detection until a page reload.
  it("lets the user retry after a stall, on the fresh worker", async () => {
    const diarizationApi = fakeDiarizationApi();
    diarizationApi.segmentAndEmbedRange.mockImplementation(() => new Promise(() => {}));
    const { engine } = buildEngine({ diarizationApi, diarizationWatchdogMs: 20 });

    await expect(
      engine.diarizer().segmentAndEmbedRange("run-1", new Float32Array(4), 0),
    ).rejects.toThrow();

    await expect(engine.diarizer().beginRangedDiarization()).resolves.toBe("run-1");
  });

  it("a worker crash also frees the lock, so a retry is possible after one too", async () => {
    const diarizationApi = fakeDiarizationApi();
    diarizationApi.segmentAndEmbedRange.mockImplementation(() => new Promise(() => {}));
    const { engine, diarizationWorkers } = buildEngine({
      diarizationApi,
      diarizationWatchdogMs: 60_000,
    });
    const diarizer = engine.diarizer();

    const pending = diarizer.segmentAndEmbedRange("run-1", new Float32Array(4), 0);
    await Promise.resolve();
    diarizationWorkers[0].crash("diarization worker died");
    await expect(pending).rejects.toThrow("diarization worker died");

    await expect(engine.diarizer().beginRangedDiarization()).resolves.toBe("run-1");
  });
});

// finishDiarization (whole-recording clustering, KTD6) scales far worse than a per-range step,
// so it must not race the per-range watchdog budget.
describe("Engine: finishDiarization gets its own, larger watchdog budget", () => {
  it("does not use the per-range budget: an answer that would blow the per-range budget still resolves under the finish budget", async () => {
    const diarizationApi = fakeDiarizationApi();
    const timeline = [{ startMs: 0, endMs: 1, speaker: 0 }];
    diarizationApi.finishDiarization.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve(timeline), 30)),
    );
    const { engine } = buildEngine({
      diarizationApi,
      diarizationWatchdogMs: 10, // would have fired well before the 30 ms answer
      diarizationFinishWatchdogMs: 200,
    });

    await expect(
      engine
        .diarizer()
        .finishDiarization("run-1", { clustering: { mode: "auto", distanceThreshold: 0.5 } }),
    ).resolves.toBe(timeline);
  });

  it("still fires its own watchdog when clustering itself stalls past the finish budget", async () => {
    const diarizationApi = fakeDiarizationApi();
    diarizationApi.finishDiarization.mockImplementation(() => new Promise(() => {})); // never settles
    const { engine } = buildEngine({
      diarizationApi,
      diarizationWatchdogMs: 60_000, // large — must not be what fires here
      diarizationFinishWatchdogMs: 20,
    });

    await expect(
      engine
        .diarizer()
        .finishDiarization("run-1", { clustering: { mode: "auto", distanceThreshold: 0.5 } }),
    ).rejects.toThrow();
  });
});
