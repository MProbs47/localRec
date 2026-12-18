import { describe, expect, it, vi } from "vitest";
import { problemOf } from "../diagnostics/problem";
import type { PostHocRunDeps, PostHocRunResult } from "./postHocRun";
import type { AnnotationState } from "./sessionController";
import { deferred, makeController } from "./sessionController.harness";
import {
  fakeFailingSink,
  fakeWritableSink,
  PASS_WITH_TIMELINE,
  passWith,
  reachParkedAudio,
  reachParkedAudioWithPass,
  START_RECORD,
} from "./sessionController.pass.harness";

describe("annotate() — offering and running the speaker pass", () => {
  it("a live stop parks the audio and offers the pass, but does not run it (hybrid timing)", async () => {
    const runPass = vi.fn(async () => PASS_WITH_TIMELINE);
    const { controller } = await reachParkedAudio({ runPass });

    expect(controller.getSnapshot().annotation.canRun).toBe(true);
    expect(controller.getSnapshot().annotation.status).toBe("idle");
    expect(runPass).not.toHaveBeenCalled();
  });

  it("an import runs the speaker stage on its own pass — nobody has to press anything", async () => {
    // The pass transcribes as it goes, exactly as the real one does: an empty
    // transcript would legitimately skip the speaker stage, and this test is
    // about the stage running, not about that branch.
    const runPass = async (_blob: Blob, deps: PostHocRunDeps) => {
      deps.onSegment?.({ text: "Hallo Welt", startMs: 0, endMs: 900 });
      return PASS_WITH_TIMELINE;
    };
    const { controller, engine } = makeController({ runPass });

    await controller.importAudio(new Blob(["audio"]), "de");

    expect(engine.diarizerCalls).toBeGreaterThan(0);
    expect(controller.getSnapshot().annotation.status).toBe("done");
  });

  it("success: the timeline lands in the snapshot, the speaker files are written, the stage is done", async () => {
    const output = fakeWritableSink();
    const { controller, coordinator } = await reachParkedAudio({
      runPass: async () => PASS_WITH_TIMELINE,
    });
    coordinator.sink = output.sink;

    await controller.annotate();

    expect(controller.getSnapshot().annotation.status).toBe("done");
    expect(controller.getSnapshot().annotation.aligned).toHaveLength(1);
    expect(output.opened).toEqual([
      "transkript-2026-12-18-1430-sprecher.txt",
      "transkript-2026-12-18-1430-sprecher.srt",
    ]);
  });
});

describe("annotate() — a failing speaker pass", () => {
  // SD-3, verbatim: the speaker half failing is a degradation, never a failure
  // of the session. The plain transcript stays exactly where it was.
  it('a failed pass sets the stage to "skipped", reports DIARIZATION_SKIPPED, and leaves the transcript standing', async () => {
    const runPass = vi.fn(async () => {
      throw new Error("embedder session died");
    });
    const { controller, onProblem, transcriptStore } = await reachParkedAudio({ runPass });

    await controller.annotate();

    expect(controller.getSnapshot().annotation.status).toBe("skipped");
    expect(controller.getSnapshot().annotation.aligned).toBeNull();
    expect(controller.getSnapshot().phase).toBe("finished"); // not a failed session
    expect(onProblem).toHaveBeenCalledWith(
      problemOf("DIARIZATION_SKIPPED", { detail: "embedder session died" }),
    );
    expect(transcriptStore.appended).toHaveLength(1);
  });
});

describe("annotate() — the speaker pass", () => {
  it("an empty transcript skips without running a pass at all", async () => {
    const runPass = vi.fn(async () => PASS_WITH_TIMELINE);
    const harness = makeController({ runPass });
    harness.coordinator.readRecordedAudioImpl = async () => new Blob(["recorded"]);
    await harness.controller.start({ mode: "record", language: "de", startable: true });
    await harness.controller.stop(); // nothing appended — nothing transcribed

    await harness.controller.annotate();

    expect(harness.controller.getSnapshot().annotation.status).toBe("skipped");
    expect(runPass).not.toHaveBeenCalled();
  });

  /**
   * The second guard the in-flight flag used to be. It is gone: the
   * refusal reads `annotation.status`, the same public fact `StoppedScreen`
   * reads to hide the control — one truth instead of two that can disagree —
   * and it SAYS so, because a refusal that produces no reaction at all is
   * indistinguishable from a broken button.
   */
  it("a second annotate() on the same session is refused with ANNOTATION_BUSY, not silently", async () => {
    const held = deferred<PostHocRunResult>();
    const runPass = vi.fn(() => held.promise);
    const { controller, onProblem } = await reachParkedAudio({ runPass });

    const first = controller.annotate();
    await Promise.resolve(); // let the pass reach `runPass`
    await controller.annotate();

    expect(runPass).toHaveBeenCalledTimes(1);
    expect(onProblem).toHaveBeenCalledWith(problemOf("ANNOTATION_BUSY"));

    held.resolve(PASS_WITH_TIMELINE);
    await first;
  });

  it("setSpeakerCount reaches the pass as knownSpeakerCount, and a new run forgets it", async () => {
    // Driven through the real consumer: the count only becomes visible where
    // it is actually used, in the `finishDiarization` call that clusters.
    const runPass = async (_blob: Blob, deps: PostHocRunDeps) => {
      await deps.diarization!.begin();
      await deps.diarization!.finish();
      return PASS_WITH_TIMELINE;
    };
    const { controller, engine } = await reachParkedAudio({ runPass });

    controller.setSpeakerCount(3);
    expect(controller.getSnapshot().annotation.speakerCount).toBe(3);
    await controller.annotate();

    expect(engine.diarizerHandle.calls.finishOptions[0]?.knownSpeakerCount).toBe(3);

    await controller.start({ mode: "record", language: "de", startable: true });
    expect(controller.getSnapshot().annotation.speakerCount).toBeNull();
  });
});

describe("annotate() — the speaker pass", () => {
  // Bug fix: a failed writeSpeakerTranscripts() must reach the user, not just the console.
  it("a failed speaker-file write reports TRANSCRIPT_WRITE_FAILED but still finishes the stage", async () => {
    const { controller, coordinator, onProblem } = await reachParkedAudio({
      runPass: async () => PASS_WITH_TIMELINE,
    });
    coordinator.sink = fakeFailingSink();

    await controller.annotate();

    expect(onProblem).toHaveBeenCalledWith(problemOf("TRANSCRIPT_WRITE_FAILED"));
    expect(controller.getSnapshot().annotation.status).toBe("done"); // today's behaviour: best-effort, not a session failure
  });

  it("a failed speaker-file write also marks the Run as not fully saved", async () => {
    const { controller, coordinator } = await reachParkedAudio({
      runPass: async () => PASS_WITH_TIMELINE,
    });
    coordinator.sink = fakeFailingSink();

    await controller.annotate();

    expect(controller.getSnapshot().saveFailed).toBe(true);
  });
});

describe("annotate() — progress of the Annotation", () => {
  it("shows the Annotation running with no Ranges, then completed-of-N for each embedded Range", async () => {
    const seen: Array<{ status: string; ranges: AnnotationState["ranges"] }> = [];
    const { controller } = await reachParkedAudioWithPass(async (deps, annotation) => {
      seen.push({ status: annotation().status, ranges: annotation().ranges });
      deps.onRangeCount?.(3);
      seen.push({ status: annotation().status, ranges: annotation().ranges });
      await deps.diarization?.begin();
      for (const startMs of [0, 1000]) {
        await deps.diarization?.segmentAndEmbedRange(new Float32Array(0), startMs);
        seen.push({ status: annotation().status, ranges: annotation().ranges });
      }
      return PASS_WITH_TIMELINE;
    });

    await controller.annotate();

    expect(seen).toEqual([
      { status: "running", ranges: null },
      { status: "running", ranges: { done: 0, total: 3 } },
      { status: "running", ranges: { done: 1, total: 3 } },
      { status: "running", ranges: { done: 2, total: 3 } },
    ]);
  });

  // Pinned as is: the doc comment on `AnnotationState.ranges` says `null` when
  // nothing is running, but a finished pass leaves its last count standing.
  it("leaves the last Range count in the snapshot once the Annotation is done", async () => {
    const { controller } = await reachParkedAudioWithPass(async (deps) => {
      deps.onRangeCount?.(2);
      return PASS_WITH_TIMELINE;
    });

    await controller.annotate();

    expect(controller.getSnapshot().annotation.status).toBe("done");
    expect(controller.getSnapshot().annotation.ranges).toEqual({ done: 0, total: 2 });
  });
});

describe("annotate() — progress before a count and across Runs", () => {
  it("a Range finishing before any count was reported keeps the progress at null", async () => {
    const { controller } = await reachParkedAudioWithPass(async (deps, annotation) => {
      await deps.diarization?.begin();
      await deps.diarization?.segmentAndEmbedRange(new Float32Array(0), 0);
      expect(annotation().ranges).toBeNull();
      return PASS_WITH_TIMELINE;
    });

    await controller.annotate();

    expect(controller.getSnapshot().annotation.status).toBe("done");
  });

  it("a new Run discards the progress of a superseded pass without failing its Range loop", async () => {
    const gate = deferred();
    let thrown: unknown = null;
    const { controller } = await reachParkedAudioWithPass(async (deps) => {
      await gate.promise;
      try {
        deps.onRangeCount?.(5);
        await deps.diarization?.begin();
        await deps.diarization?.segmentAndEmbedRange(new Float32Array(0), 0);
      } catch (error) {
        thrown = error;
      }
      return PASS_WITH_TIMELINE;
    });

    const pass = controller.annotate();
    await controller.start(START_RECORD);
    gate.resolve();
    await pass;

    expect(thrown).toBeNull();
    expect(controller.getSnapshot().annotation.ranges).toBeNull();
    expect(controller.getSnapshot().annotation.status).toBe("idle");
  });
});

describe("annotate() — how the Annotation ends", () => {
  it("a pass that carries its own speaker failure ends skipped with that message as the reason", async () => {
    const { controller, onProblem } = await reachParkedAudio({
      runPass: async () => passWith({ diarizationError: new Error("embedder died in range 2") }),
    });

    await controller.annotate();

    expect(controller.getSnapshot().annotation.status).toBe("skipped");
    expect(onProblem).toHaveBeenCalledWith(
      problemOf("DIARIZATION_SKIPPED", { detail: "embedder died in range 2" }),
    );
  });

  it("a non-Error rejection is reported as its string form, an empty message as no detail", async () => {
    const rejections: unknown[] = ["plain string reason", new Error("")];
    const { controller, onProblem } = await reachParkedAudio({
      runPass: async () => {
        throw rejections.shift();
      },
    });

    await controller.annotate();
    await controller.annotate();

    expect(onProblem).toHaveBeenNthCalledWith(
      1,
      problemOf("DIARIZATION_SKIPPED", { detail: "plain string reason" }),
    );
    expect(onProblem).toHaveBeenNthCalledWith(2, problemOf("DIARIZATION_SKIPPED"));
  });
});

describe("annotate() — a failed or speakerless pass", () => {
  it("failing to load the speaker models ends skipped without ever opening the recording", async () => {
    const runPass = vi.fn(async () => PASS_WITH_TIMELINE);
    const { controller, engine, onProblem } = await reachParkedAudio({ runPass });
    vi.spyOn(engine.diarizerHandle, "initialize").mockRejectedValueOnce(new Error("no models"));

    await controller.annotate();

    expect(runPass).not.toHaveBeenCalled();
    expect(controller.getSnapshot().annotation.status).toBe("skipped");
    expect(onProblem).toHaveBeenCalledWith(
      problemOf("DIARIZATION_SKIPPED", { detail: "no models" }),
    );
  });

  // Pinned as is: `pass.timeline ?? []` — a pass without a timeline and
  // without an error counts as a successful, speakerless one.
  it("a pass with neither timeline nor error finishes done with every speaker null", async () => {
    const { controller, onProblem } = await reachParkedAudio({ runPass: async () => passWith() });

    await controller.annotate();

    expect(controller.getSnapshot().annotation.status).toBe("done");
    expect(controller.getSnapshot().annotation.aligned?.map((s) => s.speaker)).toEqual([null]);
    expect(onProblem).not.toHaveBeenCalled();
  });
});

describe("annotate() — reporting, retrying and what it is handed", () => {
  it("reports empty Ranges before failed Ranges, each with its count and the total", async () => {
    const { controller, onProblem } = await reachParkedAudio({
      runPass: async () =>
        passWith({
          timeline: [],
          rangeCount: 6,
          emptyRanges: 2,
          failedRanges: 1,
          firstFailureDetails: "range 4 unreadable",
        }),
    });

    await controller.annotate();

    expect(onProblem.mock.calls.map(([problem]) => problem)).toEqual([
      problemOf("RANGE_EMPTY", { context: { count: 2, total: 6 } }),
      problemOf("RANGE_FAILED", { detail: "range 4 unreadable", context: { count: 1, total: 6 } }),
    ]);
    expect(controller.getSnapshot().annotation.status).toBe("done");
  });

  it("after a skipped pass the same session can retry, and the retry withdraws the stale notice", async () => {
    let attempts = 0;
    const { controller, clearProblem } = await reachParkedAudio({
      runPass: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("first attempt died");
        return PASS_WITH_TIMELINE;
      },
    });
    await controller.annotate();
    expect(controller.getSnapshot().annotation.status).toBe("skipped");
    clearProblem.mockClear();

    await controller.annotate();

    expect(clearProblem).toHaveBeenCalledWith("DIARIZATION_SKIPPED");
    expect(controller.getSnapshot().annotation.status).toBe("done");
  });
});
