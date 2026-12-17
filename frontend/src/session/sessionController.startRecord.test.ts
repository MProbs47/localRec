import { describe, expect, it, vi } from "vitest";
import { problemOf } from "../diagnostics/problem";
import { deferred, fakeMediaStream, fakeSink, makeController } from "./sessionController.harness";
import { START_RECORD } from "./sessionController.pass.harness";

// --- start(): call protocol ------------------------------------------------

describe("start() — record mode", () => {
  // 1: asserted as an ORDER between the four collaborators, not as call counts.
  it("drives the collaborators in this exact order: getUserMedia -> capture.start -> coordinator.start -> engine.startLive", async () => {
    const order: string[] = [];
    const { controller, engine, capture, coordinator } = makeController({
      getUserMedia: async () => {
        order.push("getUserMedia");
        return fakeMediaStream(1).stream;
      },
    });
    capture.onStart = () => order.push("capture.start");
    coordinator.onStart = () => order.push("coordinator.start");
    engine.onStartLive = () => order.push("engine.startLive");

    const outcome = await controller.start({ mode: "record", language: "de", startable: true });

    expect(outcome).toBe("started");
    expect(order).toEqual([
      "getUserMedia",
      "capture.start",
      "coordinator.start",
      "engine.startLive",
    ]);
  });

  // 3: not startable — startability is checked FIRST, before any collaborator is touched.
  it("start({ startable: false }) is rejected, and no collaborator is touched", async () => {
    const getUserMedia = vi.fn(async () => fakeMediaStream(1).stream);
    const { controller, capture, coordinator, engine } = makeController({ getUserMedia });

    const outcome = await controller.start({ mode: "record", language: "de", startable: false });

    expect(outcome).toBe("rejected");
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(capture.startCalls).toEqual([]);
    expect(coordinator.startCalls).toBe(0);
    expect(engine.startLiveCalls).toEqual([]);
  });
});

describe("start() — record mode", () => {
  // 4 / #1 (double start): a second intent fired into the gap before the first `await`.
  it("#1 double start: a second start() while getUserMedia is pending is rejected, getUserMedia stays called once, and busy stays true throughout", async () => {
    const gate = deferred<MediaStream>();
    const getUserMedia = vi.fn(() => gate.promise);
    const { controller } = makeController({ getUserMedia });

    const first = controller.start({ mode: "record", language: "de", startable: true });
    expect(controller.getSnapshot().busy).toBe(true);

    const second = await controller.start({ mode: "record", language: "de", startable: true });
    expect(second).toBe("rejected");
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().busy).toBe(true); // the first attempt is still in flight

    gate.resolve(fakeMediaStream(1).stream);
    await expect(first).resolves.toBe("started");
    expect(controller.getSnapshot().busy).toBe(false);
  });

  // 5 / #4 (stop-then-start race): the guard also covers `stop()` — a start
  // fired into an in-flight stop's drain must not land a second session on
  // top of the one still being torn down.
  it("#4 stop-then-start: a start() during the stop drain is rejected, and coordinator.start stays at 1", async () => {
    const { controller, engine, coordinator } = makeController();
    await controller.start({ mode: "record", language: "de", startable: true });
    expect(coordinator.startCalls).toBe(1);

    const gate = deferred<void>();
    engine.stopLiveImpl = () => gate.promise;

    const stopPromise = controller.stop();
    const startOutcome = await controller.start({
      mode: "record",
      language: "de",
      startable: true,
    });

    expect(startOutcome).toBe("rejected");
    expect(coordinator.startCalls).toBe(1);

    gate.resolve();
    await stopPromise;
  });
});

describe("start() — record mode", () => {
  // 7: `engine.stopLive()` must RESOLVE before `coordinator.stop()` is called, so `.txt`/`.srt` are never written empty.
  it("stop ordering: engine.stopLive resolves before coordinator.stop is called", async () => {
    const order: string[] = [];
    const { controller, engine, coordinator } = makeController();
    await controller.start({ mode: "record", language: "de", startable: true });

    const gate = deferred<void>();
    engine.stopLiveImpl = () =>
      gate.promise.then(() => {
        order.push("stopLive-resolved");
      });
    coordinator.onStop = () => order.push("coordinator.stop-called");

    const stopPromise = controller.stop();
    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual([]); // neither has happened yet — stopLive is still pending

    gate.resolve();
    await stopPromise;

    expect(order).toEqual(["stopLive-resolved", "coordinator.stop-called"]);
  });

  // 9b: no recorder ran, so there is nothing to park; read via `annotation.canRun`.
  it("a live stop with no recorded audio parks nothing — the speaker action stays unavailable", async () => {
    const { controller } = makeController();
    await controller.start({ mode: "record", language: "de", startable: true });
    // default readRecordedAudioImpl resolves null

    await controller.stop();

    expect(controller.getSnapshot().annotation.canRun).toBe(false);
    expect(controller.getSnapshot().phase).toBe("finished");
  });
});

describe("start() — record mode", () => {
  // 10: an unreadable `.webm` is a `degraded` report, not a run-ending failure.
  it('a readRecordedAudio rejection reports RECORDING_UNREADABLE and still ends the run at "finished"', async () => {
    const { controller, coordinator, onProblem } = makeController();
    await controller.start({ mode: "record", language: "de", startable: true });
    coordinator.readRecordedAudioImpl = async () => {
      throw new Error("disk error");
    };

    await controller.stop();

    expect(onProblem).toHaveBeenCalledWith(problemOf("RECORDING_UNREADABLE"));
    expect(controller.getSnapshot().phase).toBe("finished");
  });

  // 11a: liveCapture.start() rejecting in record mode.
  it("liveCapture.start() rejecting reports RECORD_START_FAILED and falls back to idle", async () => {
    const { controller, capture, onProblem } = makeController();
    capture.startImpl = async () => {
      throw new Error("capture graph failed");
    };

    const outcome = await controller.start({ mode: "record", language: "de", startable: true });

    expect(outcome).toBe("start-failed");
    expect(onProblem).toHaveBeenCalledWith(problemOf("RECORD_START_FAILED"));
    expect(controller.getSnapshot().phase).toBe("idle");
    expect(capture.stopCalls).toBe(1); // torn back down, nothing half-open
  });

  // 11b: coordinator.start() rejecting in record mode, with a deferred fake.
  it("coordinator.start() rejecting (deferred) reports RECORD_START_FAILED and falls back to idle", async () => {
    const { controller, coordinator, capture, onProblem } = makeController();
    const gate = deferred<void>();
    coordinator.startImpl = () => gate.promise;

    const pending = controller.start({ mode: "record", language: "de", startable: true });
    // let getUserMedia + capture.start settle so coordinator.start is actually in flight
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    gate.reject(new Error("disk full"));
    const outcome = await pending;

    expect(outcome).toBe("start-failed");
    expect(onProblem).toHaveBeenCalledWith(problemOf("RECORD_START_FAILED"));
    expect(controller.getSnapshot().phase).toBe("idle");
    expect(capture.stopCalls).toBe(1);
  });
});

describe("start() — record mode", () => {
  // Mic denial in record mode: `getUserMedia` threw, so `capture.start` is never reached.
  it('record-mode mic denial: outcome "mic-denied", capture.start never called, phase stays "idle"', async () => {
    const { controller, capture } = makeController({
      getUserMedia: async () => {
        throw new Error("permission denied");
      },
    });

    const outcome = await controller.start({ mode: "record", language: "de", startable: true });

    expect(outcome).toBe("mic-denied");
    expect(capture.startCalls).toEqual([]);
    expect(controller.getSnapshot().phase).toBe("idle");
  });

  // O1: first drives the controller to 'finished', THEN fails a start, so it only passes if
  // `start()` really publishes phase 'idle' after the guard.
  it('a failed start after a finished session returns the phase to "idle", not "finished"', async () => {
    let micCalls = 0;
    const { controller } = makeController({
      getUserMedia: async () => {
        micCalls += 1;
        if (micCalls === 1) return fakeMediaStream(1).stream;
        throw new Error("permission denied");
      },
    });

    await controller.start({ mode: "record", language: "de", startable: true });
    await controller.stop();
    expect(controller.getSnapshot().phase).toBe("finished");

    const outcome = await controller.start({ mode: "record", language: "de", startable: true });

    expect(outcome).toBe("mic-denied");
    expect(controller.getSnapshot().phase).toBe("idle");
  });
});

describe("start() — exits and what they leave behind", () => {
  it("feeds live audio to the engine, hands it the language and reports no problem", async () => {
    const { controller, capture, engine, onProblem } = makeController();

    const outcome = await controller.start({ mode: "record", language: "en", startable: true });

    const pcm = new Float32Array(2);
    capture.startCalls[0]?.onPcm?.(pcm);
    expect(outcome).toBe("started");
    expect(engine.feedAudioCalls).toEqual([pcm]);
    expect(engine.startLiveCalls).toEqual(["en"]);
    expect(onProblem).not.toHaveBeenCalled();
    expect(controller.getSnapshot().busy).toBe(false);
  });

  it.each(["record", "meeting"] as const)(
    "a silent microphone in %s mode is reported as MIC_SILENT while the Recording runs on",
    async (mode) => {
      const { controller, capture, onProblem } = makeController();
      await controller.start({ mode, language: "de", startable: true });

      capture.startCalls[0]?.onMicSilence?.();

      expect(onProblem).toHaveBeenCalledWith(problemOf("MIC_SILENT"));
      expect(controller.getSnapshot().phase).toBe("recording");
    },
  );
});

describe("start() — retries and what a failed start leaves behind", () => {
  it("a failed start has already reset the transcript, and the next start can succeed", async () => {
    let denied = true;
    const { controller, transcriptStore } = makeController({
      getUserMedia: async () => {
        if (denied) throw new Error("permission denied");
        return fakeMediaStream(1).stream;
      },
    });

    expect(await controller.start(START_RECORD)).toBe("mic-denied");
    expect(transcriptStore.resetCalls).toBe(1);
    denied = false;

    expect(await controller.start(START_RECORD)).toBe("started");
    expect(controller.getSnapshot().phase).toBe("recording");
  });

  it("a coordinator that fails to start leaves the output target unchosen", async () => {
    const { controller, coordinator } = makeController();
    coordinator.sink = fakeSink("live-mirror", "Folder");
    coordinator.outputName = "Folder";
    coordinator.startImpl = async () => {
      throw new Error("disk full");
    };

    expect(await controller.start(START_RECORD)).toBe("start-failed");

    expect(controller.getSnapshot().output.chosen).toBe(false);
  });

  it("start({ startable: false }) after a finished Recording changes neither phase nor transcript", async () => {
    const { controller, transcriptStore } = makeController();
    await controller.start(START_RECORD);
    await controller.stop();
    const resets = transcriptStore.resetCalls;

    const outcome = await controller.start({ mode: "record", language: "de", startable: false });

    expect(outcome).toBe("rejected");
    expect(controller.getSnapshot().phase).toBe("finished");
    expect(transcriptStore.resetCalls).toBe(resets);
  });
});
