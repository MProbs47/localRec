import { describe, expect, it, vi } from "vitest";
import { AudioDecodeError, type AudioDecodeErrorCode } from "../audio/audioDecode";
import type { PcmRangeSource } from "../audio/pcmRangeSource";
import { problemOf } from "../diagnostics/problem";
import { makeController } from "./sessionController.harness";
import { PASS_WITH_TIMELINE, passWith, transcribingPass } from "./sessionController.pass.harness";

// --- importAudio() -----------------------------------------------------

describe("importAudio()", () => {
  // 13: the reported detail is the raw `Error.message`, never translated
  // copy — `problem.ts`'s own contract (`detail` is "Technical detail
  // (Error.message)"), and `src/session/**` carries no i18n import at all
  // (`src/trust/i18nBoundary.ts`), so a translated string here would be a
  // structural violation, not just a style one.
  it("an import failure reports a detail that is the raw Error.message, not translated copy", async () => {
    const rawMessage = "ENOENT: folder not found";
    const runPass = vi.fn(async () => {
      throw new Error(rawMessage);
    });
    const { controller, onProblem } = makeController({ runPass });

    await controller.importAudio(new Blob(["x"]), "de");

    expect(onProblem).toHaveBeenCalledWith(problemOf("IMPORT_FAILED", { detail: rawMessage }));
    expect(controller.getSnapshot().phase).toBe("failed");
  });

  // The file could not be opened or decoded: the fatal screen names WHICH
  // failure it was and carries the preformatted support report as its detail.
  it.each<Exclude<AudioDecodeErrorCode, "AUDIO_RANGE_READ_FAILED">>([
    "AUDIO_EMPTY_FILE",
    "AUDIO_DECODE_REJECTED",
    "AUDIO_NO_AUDIO_TRACK",
  ])("an import that fails with %s reports that code with the decode details", async (code) => {
    const runPass = vi.fn(async () => {
      throw new AudioDecodeError(code, "could not read it", {
        details: "support report text",
      });
    });
    const { controller, onProblem } = makeController({ runPass });

    await controller.importAudio(new Blob(["x"]), "de");

    expect(onProblem).toHaveBeenCalledTimes(1);
    expect(onProblem).toHaveBeenCalledWith(problemOf(code, { detail: "support report text" }));
    expect(controller.getSnapshot().phase).toBe("failed");
  });

  it("a decode failure without a support report falls back to its message as the detail", async () => {
    const runPass = vi.fn(async () => {
      throw new AudioDecodeError("AUDIO_EMPTY_FILE", "zero bytes");
    });
    const { controller, onProblem } = makeController({ runPass });

    await controller.importAudio(new Blob(["x"]), "de");

    expect(onProblem).toHaveBeenCalledTimes(1);
    expect(onProblem).toHaveBeenCalledWith(
      problemOf("AUDIO_EMPTY_FILE", { detail: "AUDIO_EMPTY_FILE: zero bytes" }),
    );
  });
});

describe("importAudio()", () => {
  // Structurally unreachable (a range failure is contained per range), but the
  // branch exists so the screen is never blank: it degrades to IMPORT_FAILED.
  it("an AUDIO_RANGE_READ_FAILED that reaches the import catch reports IMPORT_FAILED with its message", async () => {
    const runPass = vi.fn(async () => {
      throw new AudioDecodeError("AUDIO_RANGE_READ_FAILED", "range 3 failed", {
        details: "support report text",
      });
    });
    const { controller, onProblem } = makeController({ runPass });

    await controller.importAudio(new Blob(["x"]), "de");

    expect(onProblem).toHaveBeenCalledTimes(1);
    expect(onProblem).toHaveBeenCalledWith(
      problemOf("IMPORT_FAILED", { detail: "AUDIO_RANGE_READ_FAILED: range 3 failed" }),
    );
  });

  // Plan 009 U3 step 5: the success path's phase pair. `phase: 'processing'`
  // is published synchronously, before the `#runPass` promise is even
  // returned (it is what makes a second meeting stop a no-op, #9) — checked
  // before awaiting. `'finished'` follows once the (default, no-op) pass
  // resolves.
  it('importAudio success path: phase goes to "processing" then "finished"', async () => {
    const { controller } = makeController();

    const pending = controller.importAudio(new Blob(["audio"]), "de");
    expect(controller.getSnapshot().phase).toBe("processing");

    await pending;

    expect(controller.getSnapshot().phase).toBe("finished");
  });

  /**
   * Finding #4: `importAudio()` had no re-entrancy guard at all — two
   * concurrent calls both called `transcriptStore.reset()` and raced each
   * other's pass. Brought under the same `#runExclusive` discipline
   * `start()`/`stop()` already use: the second call is refused (a silent
   * no-op), the same pattern a second concurrent `start()` uses.
   */
  it("(#4) two un-awaited importAudio() calls run the pipeline once — the second is refused", async () => {
    const runPass = vi.fn(async () => ({
      rangeCount: 0,
      timeline: null,
      emptyRanges: 0,
      failedRanges: 0,
    }));
    const { controller, transcriptStore } = makeController({ runPass });

    const first = controller.importAudio(new Blob(["one"]), "de");
    const second = controller.importAudio(new Blob(["two"]), "de");
    await Promise.all([first, second]);

    expect(runPass).toHaveBeenCalledTimes(1);
    expect(transcriptStore.resetCalls).toBe(1);
    expect(controller.getSnapshot().phase).toBe("finished");
  });
});

describe("importAudio()", () => {
  it("reports RANGE_FAILED with the first failed range's reader diagnostics as its detail", async () => {
    const runPass = vi.fn(async () => ({
      rangeCount: 3,
      timeline: null,
      emptyRanges: 0,
      failedRanges: 2,
      firstFailureDetails: "container: mp4\nfailed while reading range 1",
    }));
    const { controller, onProblem } = makeController({ runPass });

    await controller.importAudio(new Blob(["x"]), "de");

    expect(onProblem).toHaveBeenCalledWith({
      code: "RANGE_FAILED",
      severity: "degraded",
      detail: "container: mp4\nfailed while reading range 1",
      context: { count: 2, total: 3 },
    });
  });

  /**
   * Finding #4: an import used to reset the transcript store out from under
   * a live recording — the store `RecordingCoordinator.handleFinal` is
   * still appending to. Refused outside `'idle'`/`'finished'`, same as
   * `start()`'s own phase precondition.
   */
  it('(#4) an importAudio() call during "recording" is refused, not applied mid-run', async () => {
    const runPass = vi.fn(async () => ({
      rangeCount: 0,
      timeline: null,
      emptyRanges: 0,
      failedRanges: 0,
    }));
    const { controller, transcriptStore } = makeController({ runPass });

    await controller.start({ mode: "record", language: "de", startable: true });
    expect(controller.getSnapshot().phase).toBe("recording");
    transcriptStore.resetCalls = 0; // only count resets from here on

    await controller.importAudio(new Blob(["during-recording"]), "de");

    expect(runPass).not.toHaveBeenCalled();
    expect(transcriptStore.resetCalls).toBe(0);
    expect(controller.getSnapshot().phase).toBe("recording"); // untouched
  });
});

describe("importAudio() — the Annotation half of the pass", () => {
  it("a pass that carries its own speaker failure keeps the transcript and ends the Annotation skipped", async () => {
    const runPass = transcribingPass(passWith({ diarizationError: new Error("clustering died") }));
    const { controller, onProblem, transcriptStore } = makeController({ runPass });

    await controller.importAudio(new Blob(["audio"]), "de");

    expect(controller.getSnapshot().phase).toBe("finished");
    expect(controller.getSnapshot().annotation.status).toBe("skipped");
    expect(controller.getSnapshot().annotation.canRun).toBe(true);
    expect(transcriptStore.appended).toHaveLength(1);
    expect(onProblem).toHaveBeenCalledWith(
      problemOf("DIARIZATION_SKIPPED", { detail: "clustering died" }),
    );
  });
});

describe("importAudio() — the Annotation half without a usable timeline", () => {
  it("an empty transcript with a timeline skips quietly, with nothing reported", async () => {
    const runPass = async () => PASS_WITH_TIMELINE;
    const { controller, onProblem } = makeController({ runPass });

    await controller.importAudio(new Blob(["audio"]), "de");

    expect(controller.getSnapshot().annotation.status).toBe("skipped");
    expect(controller.getSnapshot().annotation.aligned).toBeNull();
    expect(onProblem).not.toHaveBeenCalled();
  });

  it("loads the speaker models before the first Range and reports empty Ranges once at the end", async () => {
    const pass = passWith({ timeline: [], rangeCount: 4, emptyRanges: 1 });
    const runPass = transcribingPass(pass, async (deps) => {
      await deps.diarization?.begin();
    });
    const { controller, engine, onProblem } = makeController({ runPass });

    await controller.importAudio(new Blob(["audio"]), "de");

    expect(engine.diarizerHandle.initialize).toHaveBeenCalledTimes(1);
    expect(onProblem).toHaveBeenCalledTimes(1);
    expect(onProblem).toHaveBeenCalledWith(
      problemOf("RANGE_EMPTY", { context: { count: 1, total: 4 } }),
    );
  });
});

describe("importAudio() — what the pass is handed and how a failure leaves the Annotation", () => {
  it("a failed import puts the Annotation back to untouched and withdraws the skip notice", async () => {
    const clearProblem = vi.fn();
    const runPass = async () => {
      // Only a clear made after the pass has failed counts: beginning the import already cleared once.
      clearProblem.mockClear();
      throw new Error("could not open the file");
    };
    const { controller } = makeController({ runPass, clearProblem });

    await controller.importAudio(new Blob(["audio"]), "de");

    expect(controller.getSnapshot().phase).toBe("failed");
    expect(controller.getSnapshot().annotation.status).toBe("idle");
    expect(controller.getSnapshot().annotation.canRun).toBe(false);
    expect(clearProblem).toHaveBeenCalledWith("DIARIZATION_SKIPPED");
  });

  it("a rejection that is not an Error reports IMPORT_FAILED without a detail", async () => {
    const runPass = async () => {
      throw "not an error object";
    };
    const { controller, onProblem } = makeController({ runPass });

    await controller.importAudio(new Blob(["audio"]), "de");

    expect(onProblem).toHaveBeenCalledWith(problemOf("IMPORT_FAILED"));
    expect(controller.getSnapshot().phase).toBe("failed");
  });
});

describe("importAudio() — phases, language and source opener", () => {
  it("walks decoding then transcribing, and transcribes in the language the import was given", async () => {
    const phases: string[] = [];
    const pcm = new Float32Array(4);
    const onProgress = vi.fn();
    const { controller, engine } = makeController({
      runPass: async (_blob, deps) => {
        phases.push(controller.getSnapshot().processing.phase);
        deps.onPhase?.("transcribing");
        phases.push(controller.getSnapshot().processing.phase);
        await deps.transcription?.transcribeFile(pcm, { onProgress });
        return passWith();
      },
    });

    await controller.importAudio(new Blob(["audio"]), "fr");

    expect(phases).toEqual(["decoding", "transcribing"]);
    expect(engine.transcribeFileCalls).toEqual([{ pcm, language: "fr" }]);
  });

  it("opens the source through the injected opener, with the scan-progress hook passed on", async () => {
    const hook = vi.fn();
    const openSource = vi.fn(async () => ({}) as PcmRangeSource);
    const { controller } = makeController({
      openSource,
      runPass: async (blob, deps) => {
        await deps.openSource(blob, { onScanProgress: hook });
        return passWith();
      },
    });

    await controller.importAudio(new Blob(["audio"]), "de");

    expect(openSource).toHaveBeenCalledTimes(1);
    expect(openSource.mock.calls[0]).toEqual([expect.any(Blob), { onScanProgress: hook }]);
  });
});
