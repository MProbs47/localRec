import { describe, expect, it, vi } from "vitest";
import type { PostHocRunDeps, PostHocRunResult } from "./postHocRun";
import type { SessionControllerDeps } from "./sessionController";
import { deferred, makeController } from "./sessionController.harness";
import {
  fakeWritableSink,
  PASS_WITH_TIMELINE,
  reachParkedAudio,
  START_RECORD,
} from "./sessionController.pass.harness";

/**
 * Race #7, DOM-free — the half `App.test.tsx` drives through the screen. A
 * speaker pass outlives its session: it starts on one recording and can resolve
 * after another has begun. The token is what makes that structural rather than
 * a rule three call sites had to remember.
 */
describe("#7 the speaker pass across a session boundary", () => {
  it("a pass whose session was replaced is discarded: no speaker files, no aligned transcript", async () => {
    const held = deferred<PostHocRunResult>();
    const output = fakeWritableSink();
    const { controller, coordinator } = await reachParkedAudio({ runPass: () => held.promise });
    coordinator.sink = output.sink;

    void controller.annotate();
    await Promise.resolve();

    // A NEW recording begins while the pass is still in flight.
    await controller.start({ mode: "record", language: "de", startable: true });

    held.resolve(PASS_WITH_TIMELINE);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(output.opened).toEqual([]);
    expect(controller.getSnapshot().annotation.aligned).toBeNull();
    expect(controller.getSnapshot().annotation.status).toBe("idle");
  });

  /**
   * The same defect one `await` further in — the case the old code's longest
   * comment called "the one that fires". Writing a `.txt` and an `.srt`
   * through a file sink is not instantaneous on a long transcript, and a
   * recording started inside that window used to inherit the previous run's
   * finished speaker step.
   */
  it("a session that begins during the export write leaves the new session's stage untouched", async () => {
    const output = fakeWritableSink();
    const { controller, coordinator } = await reachParkedAudio({
      runPass: async () => PASS_WITH_TIMELINE,
    });
    coordinator.sink = output.sink;
    const release = output.block();

    const pass = controller.annotate();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(output.opened).toHaveLength(2); // the write really did start for the session that asked

    await controller.start({ mode: "record", language: "de", startable: true });
    release();
    await pass;

    expect(controller.getSnapshot().annotation.status).toBe("idle");
    expect(controller.getSnapshot().annotation.aligned).toBeNull();
  });
});

/**
 * Finding #3: a superseded run must never contaminate the session that
 * replaced it — two separate gaps in the same guard family.
 */
describe("finding #3: a superseded run does not contaminate the new session", () => {
  it("(3a) #settleAnnotation does not park a stale pass's audio on the new session", async () => {
    // The meeting-stop path fires `#runImport` fire-and-forget (`void`,
    // finding #9's own comment) — unlike `importAudio()` (finding #4), that
    // background pass runs OUTSIDE any `#runExclusive` lock. `#runImport`'s
    // `.then` publishes `phase: 'finished'` and then, in the SAME
    // synchronous tick, calls `#settleAnnotation`. `#publish` notifies
    // listeners synchronously, so a subscriber that reacts to 'finished' by
    // starting a NEW session runs — and mints a new run token — BEFORE
    // `#settleAnnotation` gets to run. That is the race, reproduced without
    // any timer trickery: a real `App` subscriber can do exactly this.
    const held = deferred<PostHocRunResult>();
    const runPass = vi.fn(() => held.promise);
    const { controller, coordinator, transcriptStore } = makeController({ runPass });

    await controller.start({ mode: "meeting", language: "de", startable: true });
    coordinator.readRecordedAudioImpl = async () => new Blob(["stale-meeting-audio"]);

    let startPromise: Promise<unknown> | null = null;
    let triggered = false;
    controller.subscribe(() => {
      if (!triggered && controller.getSnapshot().phase === "finished") {
        triggered = true;
        startPromise = controller.start({ mode: "record", language: "de", startable: true });
      }
    });

    await controller.stop(); // kicks off the fire-and-forget meeting import (#9); still in flight
    expect(runPass).toHaveBeenCalledTimes(1); // the stale meeting import's own pass, now held open

    held.resolve(PASS_WITH_TIMELINE); // publishes 'finished' -> synchronously starts the new session
    await new Promise((resolve) => setTimeout(resolve, 0));
    await startPromise;

    // The new session has its own transcript — appended AFTER start()'s own
    // reset(), so this is genuinely the new session's data.
    transcriptStore.append({ text: "new session speech", startMs: 0, endMs: 500 });

    await controller.annotate();

    // If the stale blob had been parked (the bug), `annotate()` would find
    // audio !== null and a non-empty transcript, and run a second pass.
    expect(runPass).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().annotation.status).not.toBe("running");
  });
});

describe("finding #3: a superseded run does not contaminate the new session", () => {
  it("(3b) a stale pass's gap problems (reportPassGaps) do not reach onProblem", async () => {
    const held = deferred<PostHocRunResult>();
    const output = fakeWritableSink();
    const gappyPass: PostHocRunResult = {
      rangeCount: 3,
      timeline: [],
      emptyRanges: 0,
      failedRanges: 2,
    };
    const runPass = vi.fn(() => held.promise);
    const { controller, coordinator, onProblem } = await reachParkedAudio({ runPass });
    coordinator.sink = output.sink;

    void controller.annotate();
    await Promise.resolve();

    // A NEW recording begins while the on-demand pass is still in flight.
    await controller.start({ mode: "record", language: "de", startable: true });

    held.resolve(gappyPass);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(onProblem).not.toHaveBeenCalledWith(expect.objectContaining({ code: "RANGE_FAILED" }));
    expect(onProblem).not.toHaveBeenCalledWith(expect.objectContaining({ code: "RANGE_EMPTY" }));
  });
});

/**
 * Plan 009b, U6 (GitHub issue 8): `App`'s local `deviceState` becomes a pure
 * projection, so a crash-recovered transcript needs the SESSION itself in
 * `'finished'` for it to land on the stopped screen. `adoptRecoveredTranscript`
 * is what `App.tsx`'s `resolveRecovery` will call instead of appending into
 * `transcriptStoreRef` and setting local state directly (the pre-existing
 * shape at `App.tsx:729-733`).
 */
describe("adoptRecoveredTranscript()", () => {
  it("appends every segment into the transcript store, in order, and moves the phase to finished", () => {
    const { controller, transcriptStore } = makeController();

    controller.adoptRecoveredTranscript([
      { text: "hallo", startMs: 0, endMs: 500 },
      { text: "welt", startMs: 500, endMs: 1000 },
    ]);

    expect(transcriptStore.appended).toEqual([
      { text: "hallo", startMs: 0, endMs: 500 },
      { text: "welt", startMs: 500, endMs: 1000 },
    ]);
    expect(controller.getSnapshot().phase).toBe("finished");
  });

  it("an empty recovery is a no-op for the store but still lands on finished", () => {
    const { controller, transcriptStore } = makeController();

    controller.adoptRecoveredTranscript([]);

    expect(transcriptStore.appended).toEqual([]);
    expect(controller.getSnapshot().phase).toBe("finished");
  });
});

describe("annotate() — retrying and what the pass is handed", () => {
  it("a re-run after done uses the speaker count stated in between", async () => {
    const runPass = async (_blob: Blob, deps: PostHocRunDeps) => {
      await deps.diarization?.begin();
      await deps.diarization?.finish();
      return PASS_WITH_TIMELINE;
    };
    const { controller, engine } = await reachParkedAudio({ runPass });
    await controller.annotate();

    controller.setSpeakerCount(2);
    await controller.annotate();

    const counts = engine.diarizerHandle.calls.finishOptions.map((o) => o.knownSpeakerCount);
    expect(counts).toEqual([undefined, 2]);
  });

  it("hands the parked recording and a source opener to the pass", async () => {
    const source = { name: "source" } as unknown as Awaited<
      ReturnType<NonNullable<SessionControllerDeps["openSource"]>>
    >;
    const openSource = vi.fn(async () => source);
    const opened: unknown[] = [];
    const { controller } = await reachParkedAudio({
      openSource,
      runPass: async (blob, deps) => {
        opened.push(await deps.openSource(blob, { onScanProgress: () => {} }));
        return PASS_WITH_TIMELINE;
      },
    });

    await controller.annotate();

    expect(opened).toEqual([source]);
    expect(await (openSource.mock.calls[0] as unknown as [Blob])[0].text()).toBe("recorded");
  });
});

describe("annotate() — without anything to work on", () => {
  it("with no parked recording it does nothing and says nothing", async () => {
    const runPass = vi.fn(async () => PASS_WITH_TIMELINE);
    const { controller, onProblem } = makeController({ runPass });

    await controller.annotate();

    expect(runPass).not.toHaveBeenCalled();
    expect(onProblem).not.toHaveBeenCalled();
    expect(controller.getSnapshot().annotation.status).toBe("idle");
  });

  it("a transcript store with no snapshot counts as an empty transcript and skips", async () => {
    const runPass = vi.fn(async () => PASS_WITH_TIMELINE);
    const { controller } = await reachParkedAudio({
      runPass,
      transcriptStore: { append: () => undefined, reset: () => {}, getSnapshot: () => null },
    });

    await controller.annotate();

    expect(runPass).not.toHaveBeenCalled();
    expect(controller.getSnapshot().annotation.status).toBe("skipped");
  });
});

describe("Annotation — a Run replaced while the pass lands", () => {
  it("a listener that starts a new Run on the timeline's arrival gets no speaker files from the old one", async () => {
    const output = fakeWritableSink();
    const { controller, coordinator } = await reachParkedAudio({
      runPass: async () => PASS_WITH_TIMELINE,
    });
    coordinator.sink = output.sink;
    let restarted: Promise<unknown> | null = null;
    controller.subscribe(() => {
      const { aligned } = controller.getSnapshot().annotation;
      if (aligned && !restarted) restarted = controller.start(START_RECORD);
    });

    await controller.annotate();
    await restarted;

    expect(output.opened).toEqual([]);
    expect(controller.getSnapshot().annotation.status).toBe("idle");
    expect(controller.getSnapshot().annotation.aligned).toBeNull();
  });

  it("a superseded pass that fails does not put its DIARIZATION_SKIPPED reason on the new Run", async () => {
    const held = deferred<PostHocRunResult>();
    const { controller, onProblem } = await reachParkedAudio({ runPass: () => held.promise });

    const pass = controller.annotate();
    await controller.start(START_RECORD);
    held.reject(new Error("embedder died"));
    await pass;

    expect(onProblem).not.toHaveBeenCalledWith(
      expect.objectContaining({ code: "DIARIZATION_SKIPPED" }),
    );
    expect(controller.getSnapshot().annotation.status).toBe("idle");
  });
});

describe("Annotation — what a new Run resets", () => {
  it("every new Run withdraws the stale DIARIZATION_SKIPPED notice and resets the Annotation", async () => {
    const { controller, clearProblem } = await reachParkedAudio({
      runPass: async () => PASS_WITH_TIMELINE,
    });
    controller.setSpeakerCount(2);
    clearProblem.mockClear();

    await controller.start(START_RECORD);

    expect(clearProblem).toHaveBeenCalledWith("DIARIZATION_SKIPPED");
    expect(controller.getSnapshot().annotation).toEqual({
      status: "idle",
      aligned: null,
      canRun: false,
      speakerCount: null,
      ranges: null,
    });
  });
});
