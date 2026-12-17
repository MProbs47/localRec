import { describe, expect, it, vi } from "vitest";
import { SystemAudioError } from "../audio/systemAudio";
import { problemOf } from "../diagnostics/problem";
import type { PostHocRunDeps } from "./postHocRun";
import { deferred, fakeMediaStream, makeController } from "./sessionController.harness";
import { flush, passWith, START_MEETING, START_RECORD } from "./sessionController.pass.harness";

describe("start() — meeting mode", () => {
  // 2: the meeting start call protocol — system audio strictly before the
  // mic (the picker needs THIS click's gesture), and no live transcription
  // ever runs. Order-based for the same reason as the record-mode test
  // above.
  it("captureSystemAudio runs strictly before getUserMedia, and engine.startLive is never called", async () => {
    const order: string[] = [];
    const { controller, engine } = makeController({
      captureSystemAudio: async () => {
        order.push("captureSystemAudio");
        return fakeMediaStream(1).stream;
      },
      getUserMedia: async () => {
        order.push("getUserMedia");
        return fakeMediaStream(1).stream;
      },
    });

    const outcome = await controller.start({ mode: "meeting", language: "de", startable: true });

    expect(outcome).toBe("started");
    expect(order).toEqual(["captureSystemAudio", "getUserMedia"]);
    expect(engine.startLiveCalls).toEqual([]);
  });

  // Plan 009 U3 step 5, meeting mode: `#captureSystemAudio` failing before
  // anything is acquired. All three reasons return cleanly with no problem
  // reported — the hint `App` puts on the meeting screen is the whole
  // reaction — and never touch the mic.
  it.each([
    ["no-audio-track", "no-system-audio"],
    ["aborted", "cancelled"],
  ] as const)(
    "captureSystemAudio SystemAudioError(%s) -> outcome %s, nothing acquired, no problem, phase idle",
    async (reason, expectedOutcome) => {
      const getUserMedia = vi.fn(async () => fakeMediaStream(1).stream);
      const { controller, onProblem, capture } = makeController({
        captureSystemAudio: async () => {
          throw new SystemAudioError(reason);
        },
        getUserMedia,
      });

      const outcome = await controller.start({ mode: "meeting", language: "de", startable: true });

      expect(outcome).toBe(expectedOutcome);
      expect(getUserMedia).not.toHaveBeenCalled();
      expect(capture.startCalls).toEqual([]);
      expect(onProblem).not.toHaveBeenCalled();
      expect(controller.getSnapshot().phase).toBe("idle");
    },
  );
});

describe("start() — meeting mode", () => {
  it('captureSystemAudio failing for any other reason -> outcome "capture-failed", nothing acquired, no problem, phase idle', async () => {
    const getUserMedia = vi.fn(async () => fakeMediaStream(1).stream);
    const { controller, onProblem, capture } = makeController({
      captureSystemAudio: async () => {
        throw new Error("getDisplayMedia is not available in this environment");
      },
      getUserMedia,
    });

    const outcome = await controller.start({ mode: "meeting", language: "de", startable: true });

    expect(outcome).toBe("capture-failed");
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(capture.startCalls).toEqual([]);
    expect(onProblem).not.toHaveBeenCalled();
    expect(controller.getSnapshot().phase).toBe("idle");
  });

  // Plan 009 U3 step 5, meeting mode: what makes the meeting record-only —
  // `liveCapture.start()` receives `system` but no `onPcm` at all, unlike the
  // record path (`onPcm: this.#deps.engine.feedAudio`). Asserted on the
  // options object itself, not merely on `engine.startLiveCalls` staying
  // empty (which the test above already covers for a different reason).
  it('meeting capture.start() receives "system" and no "onPcm"', async () => {
    const { stream: systemStream } = fakeMediaStream(1);
    const { controller, capture } = makeController({
      captureSystemAudio: async () => systemStream,
    });

    await controller.start({ mode: "meeting", language: "de", startable: true });

    expect(capture.startCalls).toHaveLength(1);
    const options = capture.startCalls[0];
    expect(options.system).toBe(systemStream);
    expect("onPcm" in options).toBe(false);
  });
});

describe("start() — meeting mode", () => {
  // 6 / #9 (double meeting stop): the guard blocks the second `stop()`
  // entirely — it never even reaches `coordinator.stop()` — and the
  // fire-and-forget import that the first stop kicks off still runs exactly
  // once. Only the controller can see `coordinator.stopCalls`/`runPass`'s
  // call count; the DOM suite only ever sees the eventual "stopped" screen.
  it("#9 double meeting stop: the second stop() is a no-op, and the import runs exactly once", async () => {
    const runPass = vi.fn(async () => ({
      rangeCount: 0,
      timeline: null,
      emptyRanges: 0,
      failedRanges: 0,
    }));
    const { controller, coordinator } = makeController({ runPass });
    await controller.start({ mode: "meeting", language: "de", startable: true });

    const gate = deferred<void>();
    coordinator.stopImpl = () => gate.promise;
    coordinator.readRecordedAudioImpl = async () => new Blob(["audio"]);

    const first = controller.stop();
    await controller.stop();

    expect(coordinator.stopCalls).toBe(1); // the second call never reached coordinator.stop at all

    gate.resolve();
    await first;

    expect(runPass).toHaveBeenCalledTimes(1);
  });
});

describe("start() — meeting mode", () => {
  // 8 / #10: the recorder's last chunk is written only DURING
  // `coordinator.stop()` — the blob handed onward must be read back AFTER
  // that resolves, or the trailing chunk is silently lost. Modelled by
  // making `readRecordedAudio` throw if called before `stop()` finished, so
  // a regression that races the two would fail this test instead of merely
  // truncating a file nobody is watching in CI.
  it("#10: the blob handed to the import contains the chunk written only during coordinator.stop()", async () => {
    const runPass = vi.fn(async (_blob: Blob, _deps: PostHocRunDeps) => ({
      rangeCount: 1,
      timeline: null,
      emptyRanges: 0,
      failedRanges: 0,
    }));
    const { controller, coordinator } = makeController({ runPass });
    await controller.start({ mode: "meeting", language: "de", startable: true });

    let stopped = false;
    coordinator.stopImpl = async () => {
      stopped = true;
    };
    coordinator.readRecordedAudioImpl = async () => {
      if (!stopped)
        throw new Error("read before stop() resolved — would silently drop the trailing chunk");
      return new Blob(["complete-with-trailing-chunk"]);
    };

    await controller.stop();
    // The import is fire-and-forget (#9) — give its microtask a turn.
    await Promise.resolve();
    await Promise.resolve();

    expect(runPass).toHaveBeenCalledTimes(1);
    const [blobArg] = runPass.mock.calls[0];
    expect(await blobArg.text()).toBe("complete-with-trailing-chunk");
  });

  // 9a: the meeting path's null-blob branch — no recorder ran, or the file
  // could not be read — goes straight to 'finished' with no internal import
  // and no post-hoc settle at all. Only the controller-level test can see
  // "the import never ran"; the DOM suite can only see the same 'stopped'
  // screen either way.
  it('meeting stop with no recorded audio goes straight to phase "finished", with no import and nothing parked', async () => {
    const runPass = vi.fn();
    const { controller } = makeController({ runPass });
    await controller.start({ mode: "meeting", language: "de", startable: true });
    // default readRecordedAudioImpl resolves null

    await controller.stop();

    expect(controller.getSnapshot().phase).toBe("finished");
    expect(runPass).not.toHaveBeenCalled();
    expect(controller.getSnapshot().annotation.canRun).toBe(false);
  });
});

describe("start() — meeting mode", () => {
  // 11c: liveCapture.start() rejecting in meeting mode.
  it("liveCapture.start() rejecting reports MEETING_START_FAILED and falls back to idle", async () => {
    const { controller, capture, onProblem } = makeController();
    capture.startImpl = async () => {
      throw new Error("capture graph failed");
    };

    const outcome = await controller.start({ mode: "meeting", language: "de", startable: true });

    expect(outcome).toBe("start-failed");
    expect(onProblem).toHaveBeenCalledWith(problemOf("MEETING_START_FAILED"));
    expect(controller.getSnapshot().phase).toBe("idle");
    expect(capture.stopCalls).toBe(1);
  });

  // 11d: coordinator.start() rejecting in meeting mode.
  it("coordinator.start() rejecting reports MEETING_START_FAILED and falls back to idle", async () => {
    const { controller, coordinator, capture, onProblem } = makeController();
    coordinator.startImpl = async () => {
      throw new Error("disk full");
    };

    const outcome = await controller.start({ mode: "meeting", language: "de", startable: true });

    expect(outcome).toBe("start-failed");
    expect(onProblem).toHaveBeenCalledWith(problemOf("MEETING_START_FAILED"));
    expect(controller.getSnapshot().phase).toBe("idle");
    expect(capture.stopCalls).toBe(1);
  });

  // 12: the meeting mic denial — today's silent failure gets a code, and the
  // already-granted system tracks are torn down even though nothing was
  // reported before this ticket. `stops` is asserted per-track because
  // "stopped the stream" isn't a fact `MediaStream` exposes; only its
  // tracks' own `stop()` is.
  it("meeting mic denial reports MEETING_START_FAILED and stops the already-granted system tracks", async () => {
    const { stream: systemStream, stops: systemStops } = fakeMediaStream(2);
    const { controller, onProblem } = makeController({
      captureSystemAudio: async () => systemStream,
      getUserMedia: async () => {
        throw new Error("permission denied");
      },
    });

    const outcome = await controller.start({ mode: "meeting", language: "de", startable: true });

    expect(outcome).toBe("mic-denied");
    expect(onProblem).toHaveBeenCalledWith(problemOf("MEETING_START_FAILED"));
    for (const stop of systemStops) expect(stop).toHaveBeenCalledTimes(1);
  });
});

describe("a meeting Recording's import after stop()", () => {
  it("transcribes in the language chosen at start and rides no speaker pass along", async () => {
    let diarization: unknown = "unset";
    const { controller, coordinator, engine } = makeController({
      runPass: async (_blob, deps) => {
        diarization = deps.diarization;
        await deps.transcription?.transcribeFile(new Float32Array(1));
        return passWith();
      },
    });
    coordinator.readRecordedAudioImpl = async () => new Blob(["meeting"]);
    await controller.start({ mode: "meeting", language: "it", startable: true });

    await controller.stop();
    await flush();

    expect(diarization).toBeUndefined();
    expect(engine.transcribeFileCalls.map((c) => c.language)).toEqual(["it"]);
    expect(controller.getSnapshot().annotation.canRun).toBe(true);
    expect(controller.getSnapshot().annotation.status).toBe("idle");
  });

  it("a record start after a meeting run stops through the live drain, not an import", async () => {
    const runPass = vi.fn(async () => passWith());
    const { controller, engine } = makeController({ runPass });
    await controller.start(START_MEETING);
    await controller.stop();
    await flush();

    await controller.start(START_RECORD);
    await controller.stop();

    expect(engine.stopLiveCalls).toBe(1);
    expect(runPass).not.toHaveBeenCalled();
  });
});
