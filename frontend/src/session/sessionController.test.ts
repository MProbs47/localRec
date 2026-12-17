/**
 * Plan 009 U3, steps 0-4 (GitHub issue 5, ticket 5): `SessionController`'s
 * store mechanics, `attach()`/`detach()`, the `runExclusive` guard and the
 * output-target intents (`chooseOutputTarget`/`probeMicrophone`).
 *
 * Plan 009b, U4 second half (GitHub issue 6, ticket 6): the start/stop/import
 * intents, added below. `runExclusive`, `adoptCoordinatorOutput` and
 * `coordinator`/`capture` are no longer public — the two `describe` blocks
 * that used to drive them directly were rewritten to drive the same
 * behaviour through `start()`/`stop()`/`chooseOutputTarget()`, the public
 * intents that now own it (see the comments on those blocks below).
 *
 * Every collaborator is a hand-built fake injected through the constructor —
 * no `vi.mock`, no DOM, no React (node environment, no docblock override).
 * Every fake exposes an `Impl`/`on...` hook so a test can hold a call open
 * (a `Deferred`) or record when it fired, without reaching for `vi.mock` —
 * that is the only way to pin an ordering or a race without a DOM to hold
 * the window open through user events.
 *
 * Expectations come from the pre-refactor behaviour in `App.tsx`
 * (`reportProblem`/the coordinator construction, `collectDownloads`,
 * `handleChooseImportFolder`, `prepareRecording`, `startRecording`,
 * `startMeeting`, `stopRecording`/`processAudioBlob`, the `onSegment`
 * effect, the `runExclusive` guard) — the independent source this suite is
 * measured against, never recomputed the way `sessionController.ts`
 * computes it.
 */
import { describe, expect, it, vi } from "vitest";
import type { LiveCaptureStartOptions } from "../audio/liveCapture";
import { SystemAudioError } from "../audio/systemAudio";
import { AudioDecodeError, type AudioDecodeErrorCode } from "../diarization/audioDecode";
import type { FinishDiarizationOptions } from "../diarization/diarize";
import type { SpeakerTimeline } from "../diarization/types";
import type { Diarizer } from "../engine/engine";
import type { FileSink } from "../output/fileSink";
import { SessionStore } from "../storage/sessionStore";
import type { TranscriptSegment } from "../worker/model/transcriptionEngine";
import type { TranscriptMessage } from "../worker/transcription.worker";
import type { PostHocRunDeps, PostHocRunResult } from "./postHocRun";
import { problemOf } from "./problem";
import type {
  FinalSegment,
  RecorderStarter,
  RecordingCoordinatorDeps,
} from "./recordingCoordinator";
import {
  type CaptureLike,
  type CoordinatorLike,
  type EngineLike,
  SessionController,
  type SessionControllerDeps,
  type TranscriptStoreLike,
} from "./sessionController";

// --- A deferred promise, resolved/rejected by hand — the only way to hold a
// window open (a race, an ordering) with no DOM to drive a second user
// event into it. ---------------------------------------------------------

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// --- Fakes -------------------------------------------------------------

/**
 * The diarization handle `Engine` hands out lazily. Hand-built like every
 * other collaborator here: the real one wraps a Comlink proxy over a worker
 * that cannot be loaded in Vitest at all.
 */
function fakeDiarizer(): Diarizer & { calls: { finishOptions: FinishDiarizationOptions[] } } {
  const calls = { finishOptions: [] as FinishDiarizationOptions[] };
  return {
    calls,
    initialize: vi.fn(async () => {}),
    beginRangedDiarization: vi.fn(async () => "diarization-run-1"),
    segmentAndEmbedRange: vi.fn(async () => {}),
    finishDiarization: vi.fn(async (_token: string, options: FinishDiarizationOptions) => {
      calls.finishOptions.push(options);
      return [] as SpeakerTimeline;
    }),
  } as unknown as Diarizer & { calls: { finishOptions: FinishDiarizationOptions[] } };
}

class FakeEngine implements EngineLike {
  readonly #listeners = new Set<(message: TranscriptMessage) => void>();
  disposeCalls = 0;
  readonly feedAudioCalls: Float32Array[] = [];
  readonly startLiveCalls: Array<string | undefined> = [];
  stopLiveCalls = 0;
  readonly transcribeFileCalls: Array<{ pcm: Float32Array; language: string | undefined }> = [];

  /** Test hook: fired synchronously from `startLive`, before the call is recorded — lets a test push into a shared order array without touching production code. */
  onStartLive: () => void = () => {};
  /** Test hook: the overridable async body of `stopLive` — a `Deferred` here is what holds the stop-ordering/race windows open. */
  stopLiveImpl: () => Promise<void> = async () => {};
  transcribeFileImpl: (
    pcm: Float32Array,
    onProgress?: (fraction: number) => void,
    language?: string,
  ) => Promise<TranscriptSegment[]> = async () => [];
  /** One handle for the whole fake Engine, like the real one's construct-once-reuse. */
  readonly diarizerHandle = fakeDiarizer();
  diarizerCalls = 0;

  diarizer(): Diarizer {
    this.diarizerCalls += 1;
    return this.diarizerHandle;
  }

  onSegment(cb: (message: TranscriptMessage) => void): () => void {
    this.#listeners.add(cb);
    return () => {
      this.#listeners.delete(cb);
    };
  }

  emit(message: TranscriptMessage): void {
    for (const listener of this.#listeners) listener(message);
  }

  /** Not part of `EngineLike` — the real `Engine` has it; the test asserts it is never reached through the controller. */
  dispose(): void {
    this.disposeCalls += 1;
  }

  feedAudio = (pcm: Float32Array): void => {
    this.feedAudioCalls.push(pcm);
  };

  startLive(language?: string): void {
    this.onStartLive();
    this.startLiveCalls.push(language);
  }

  async stopLive(): Promise<void> {
    this.stopLiveCalls += 1;
    return this.stopLiveImpl();
  }

  async transcribeFile(
    pcm: Float32Array,
    onProgress?: (fraction: number) => void,
    language?: string,
  ): Promise<TranscriptSegment[]> {
    this.transcribeFileCalls.push({ pcm, language });
    return this.transcribeFileImpl(pcm, onProgress, language);
  }
}

class FakeTranscriptStore implements TranscriptStoreLike {
  readonly appended: FinalSegment[] = [];
  resetCalls = 0;

  append(segment: FinalSegment): unknown {
    this.appended.push(segment);
    return segment;
  }

  reset(): void {
    this.resetCalls += 1;
    this.appended.length = 0;
  }

  /** What a speaker pass aligns against — the same array `append`/`reset` maintain, as the real store does. */
  getSnapshot(): { readonly segments: readonly FinalSegment[] } {
    return { segments: this.appended };
  }
}

class FakeCoordinator implements CoordinatorLike {
  sink: FileSink | null = null;
  outputName: string | null = null;
  readonly handleFinalCalls: FinalSegment[] = [];
  startCalls = 0;
  stopCalls = 0;

  /** Test hooks, fired synchronously at the call, before the (possibly deferred) body runs. */
  onStart: () => void = () => {};
  onStop: () => void = () => {};
  startImpl: () => Promise<void> = async () => {};
  stopImpl: () => Promise<void> = async () => {};
  readRecordedAudioImpl: () => Promise<Blob | null> = async () => null;

  async start(_startRecorder: RecorderStarter): Promise<void> {
    this.onStart();
    this.startCalls += 1;
    return this.startImpl();
  }

  async stop(): Promise<void> {
    this.onStop();
    this.stopCalls += 1;
    return this.stopImpl();
  }

  async readRecordedAudio(): Promise<Blob | null> {
    return this.readRecordedAudioImpl();
  }

  async handleFinal(segment: FinalSegment): Promise<void> {
    this.handleFinalCalls.push(segment);
  }
}

class FakeCapture implements CaptureLike {
  recordStream: MediaStream | null = null;
  stopCalls = 0;
  readonly startCalls: LiveCaptureStartOptions[] = [];

  onStart: () => void = () => {};
  startImpl: () => Promise<void> = async () => {};

  getLevel = (): number => 0;

  async start(options: LiveCaptureStartOptions): Promise<void> {
    this.onStart();
    this.startCalls.push(options);
    return this.startImpl();
  }

  stop(): void {
    this.stopCalls += 1;
  }
}

function fakeSink(kind: "live-mirror" | "fallback", name: string | undefined): FileSink {
  return {
    kind,
    name,
    openFile: () => {
      throw new Error("not used by this suite");
    },
    readFile: () => {
      throw new Error("not used by this suite");
    },
  };
}

function fakeMediaStream(trackCount: number): { stream: MediaStream; stops: Array<() => void> } {
  const stops = Array.from({ length: trackCount }, () => vi.fn());
  const tracks = stops.map((stop) => ({ stop }));
  return { stream: { getTracks: () => tracks } as unknown as MediaStream, stops };
}

function makeController(overrides: Partial<SessionControllerDeps> = {}): {
  controller: SessionController;
  engine: FakeEngine;
  transcriptStore: FakeTranscriptStore;
  capture: FakeCapture;
  coordinator: FakeCoordinator;
  onProblem: ReturnType<typeof vi.fn>;
  clearProblem: ReturnType<typeof vi.fn>;
  coordinatorDeps: RecordingCoordinatorDeps;
} {
  const engine = new FakeEngine();
  const transcriptStore = new FakeTranscriptStore();
  const capture = new FakeCapture();
  const coordinator = new FakeCoordinator();
  const onProblem = vi.fn();
  const clearProblem = vi.fn();
  let coordinatorDeps!: RecordingCoordinatorDeps;

  const controller = new SessionController({
    engine,
    transcriptStore,
    sessionStore: new SessionStore(),
    wakeLock: null,
    onProblem,
    clearProblem,
    createCoordinator: (deps) => {
      coordinatorDeps = deps;
      return coordinator;
    },
    createCapture: () => capture,
    // Sensible no-op defaults so a test that isn't about mic/system-audio/the
    // recorder doesn't have to plumb all three through just to call start().
    getUserMedia: async () => fakeMediaStream(1).stream,
    captureSystemAudio: async () => fakeMediaStream(1).stream,
    startRecorder: () => null,
    runPass: async () => ({ rangeCount: 0, timeline: null, emptyRanges: 0, failedRanges: 0 }),
    ...overrides,
  });

  return {
    controller,
    engine,
    transcriptStore,
    capture,
    coordinator,
    onProblem,
    clearProblem,
    coordinatorDeps,
  };
}

// --- 1-3: attach/detach ---------------------------------------------------

describe("attach/detach", () => {
  it("attach wires an emitted segment to both the transcript store and the coordinator", () => {
    const { controller, engine, transcriptStore, coordinator } = makeController();
    controller.attach();

    engine.emit({ type: "final", text: "hello", startMs: 0, endMs: 100 });

    expect(transcriptStore.appended).toEqual([{ text: "hello", startMs: 0, endMs: 100 }]);
    expect(coordinator.handleFinalCalls).toEqual([{ text: "hello", startMs: 0, endMs: 100 }]);
  });

  it("detach unwires both targets — a later segment reaches neither", () => {
    const { controller, engine, transcriptStore, coordinator } = makeController();
    const detach = controller.attach();
    detach();

    engine.emit({ type: "final", text: "hello", startMs: 0, endMs: 100 });

    expect(transcriptStore.appended).toEqual([]);
    expect(coordinator.handleFinalCalls).toEqual([]);
  });

  it("detach never disposes the engine, and stops capture exactly once", () => {
    const { controller, engine, capture } = makeController();
    const detach = controller.attach();
    detach();

    expect(engine.disposeCalls).toBe(0);
    expect(capture.stopCalls).toBe(1);
  });
});

// --- 5-8: chooseOutputTarget -----------------------------------------------

describe("chooseOutputTarget", () => {
  // 14: the guard is not held across the picker. DOM-free because the
  // invariant is about the SNAPSHOT (busy stays false) while a promise the
  // controller itself is awaiting is still pending — a DOM test can only
  // observe the rendered result of `busy`, not catch it mid-flight without
  // the same deferred-promise technique used here.
  it("runs outside the busy guard — the picker awaiting does not set busy", async () => {
    let resolveSink: (sink: FileSink) => void = () => {};
    const sinkPromise = new Promise<FileSink>((resolve) => {
      resolveSink = resolve;
    });
    const { controller } = makeController({ createSink: () => sinkPromise });

    const pending = controller.chooseOutputTarget();
    expect(controller.getSnapshot().busy).toBe(false);

    resolveSink(fakeSink("live-mirror", "MyFolder"));
    await expect(pending).resolves.toEqual({ chosen: true });
  });

  it("sets the output target from the sink: chosen, name, isFallback", async () => {
    const { controller } = makeController({
      createSink: async () => fakeSink("live-mirror", "MyFolder"),
    });

    const result = await controller.chooseOutputTarget();

    expect(result).toEqual({ chosen: true });
    expect(controller.getSnapshot().output).toEqual({
      chosen: true,
      name: "MyFolder",
      isFallback: false,
    });
  });

  it("a cancelled picker returns chosen:false and leaves the snapshot object untouched", async () => {
    const { controller } = makeController({
      createSink: async () => {
        throw new Error("picker cancelled");
      },
    });
    const before = controller.getSnapshot();

    const result = await controller.chooseOutputTarget();

    expect(result).toEqual({ chosen: false });
    expect(controller.getSnapshot()).toBe(before);
  });

  it("fallback honesty (a): a fallback sink from chooseOutputTarget sets isFallback true", async () => {
    const { controller } = makeController({
      createSink: async () => fakeSink("fallback", undefined),
    });

    await controller.chooseOutputTarget();

    expect(controller.getSnapshot().output.isFallback).toBe(true);
  });

  it("fallback honesty (b): the coordinator-facing createSink path records the same flag", async () => {
    const { controller, coordinatorDeps } = makeController({
      createSink: async () => fakeSink("fallback", undefined),
    });

    // The coordinator's own `createSink` dep — the second creation path
    // (`#createAndRecordSink`) — must record the fallback flag exactly like
    // `chooseOutputTarget()` does; no call site may create a sink without it.
    await coordinatorDeps.createSink();

    expect(controller.getSnapshot().output.isFallback).toBe(true);
  });
});

// --- adoptCoordinatorOutput, driven through start() -------------------------
//
// `adoptCoordinatorOutput()` stopped being public in this ticket (its three
// call sites are now internal: `#startRecord`, `#startMeeting`, `#runImport`)
// — this is a test-suite-follows-its-subject rewrite, not a weakened
// assertion: the same disagreement (`App.test.tsx:1293`'s "a chosen
// live-mirror folder, a fallback sink on the coordinator") is now observed at
// the one place it becomes visible, the end of `start()`.

describe("output target adoption, at the end of start()", () => {
  it("adopts a fallback sink retained by the coordinator, even though the chosen folder was a live mirror", async () => {
    const { controller, coordinator } = makeController({
      createSink: async () => fakeSink("live-mirror", "Testordner"),
    });
    // Creation time: the controller opened a real folder.
    await controller.chooseOutputTarget();
    expect(controller.getSnapshot().output.isFallback).toBe(false);

    // Session time: the sink the coordinator actually retains is a fallback —
    // the disagreement `App.test.tsx:1293` characterises.
    coordinator.sink = fakeSink("fallback", undefined);
    coordinator.outputName = null;

    await controller.start({ mode: "record", language: "de", startable: true });

    expect(controller.getSnapshot().output).toEqual({ chosen: true, name: null, isFallback: true });
  });

  it("carries the coordinator name through and reports isFallback false for a live-mirror sink", async () => {
    const { controller, coordinator } = makeController();
    coordinator.sink = fakeSink("live-mirror", "Testordner");
    coordinator.outputName = "Testordner";

    await controller.start({ mode: "record", language: "de", startable: true });

    expect(controller.getSnapshot().output).toEqual({
      chosen: true,
      name: "Testordner",
      isFallback: false,
    });
  });
});

// --- 9: probeMicrophone ------------------------------------------------

describe("probeMicrophone", () => {
  it("granted: stops every track, returns granted, leaves output unchanged", async () => {
    const { stream, stops } = fakeMediaStream(2);
    const { controller } = makeController({ getUserMedia: async () => stream });
    const outputBefore = controller.getSnapshot().output;

    const result = await controller.probeMicrophone();

    expect(result).toBe("granted");
    for (const stop of stops) expect(stop).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().output).toEqual(outputBefore);
  });

  it("denied: returns denied, leaves output unchanged", async () => {
    const { controller } = makeController({
      getUserMedia: async () => {
        throw new Error("permission denied");
      },
    });
    const outputBefore = controller.getSnapshot().output;

    const result = await controller.probeMicrophone();

    expect(result).toBe("denied");
    expect(controller.getSnapshot().output).toEqual(outputBefore);
  });
});

// --- 10: persistence failures --------------------------------------------

describe("onPersistenceFailure", () => {
  it("reports AUDIO_WRITE_FAILED / TRANSCRIPT_WRITE_FAILED through onProblem", () => {
    const { onProblem, coordinatorDeps } = makeController();

    coordinatorDeps.onPersistenceFailure?.({ what: "audio", error: new Error("disk full") });
    coordinatorDeps.onPersistenceFailure?.({ what: "transcript", error: new Error("disk full") });

    expect(onProblem).toHaveBeenNthCalledWith(1, problemOf("AUDIO_WRITE_FAILED"));
    expect(onProblem).toHaveBeenNthCalledWith(2, problemOf("TRANSCRIPT_WRITE_FAILED"));
  });
});

// --- 11: store discipline --------------------------------------------------

describe("store discipline", () => {
  it("notifies subscribers on a change, stops after unsubscribe, and keeps/changes snapshot identity correctly", async () => {
    const { controller } = makeController({ createSink: async () => fakeSink("live-mirror", "X") });
    const listener = vi.fn();
    const unsubscribe = controller.subscribe(listener);

    const snapshotBefore = controller.getSnapshot();
    expect(controller.getSnapshot()).toBe(snapshotBefore); // no change yet — same object

    await controller.chooseOutputTarget();
    expect(listener).toHaveBeenCalled();
    const snapshotAfter = controller.getSnapshot();
    expect(snapshotAfter).not.toBe(snapshotBefore);

    unsubscribe();
    const callsAfterUnsubscribe = listener.mock.calls.length;
    await controller.chooseOutputTarget();
    expect(listener.mock.calls.length).toBe(callsAfterUnsubscribe);
  });
});

// --- start(): call protocol ------------------------------------------------

describe("start() — record mode", () => {
  // 1: the record start call protocol, asserted as an ORDER, not as call
  // counts — a DOM test can only observe the aggregate `deviceState`
  // flipping to 'recording' (see `App.test.tsx`'s "baseline" test); only the
  // controller sees the four collaborators directly, so only here can the
  // SEQUENCE between them be pinned.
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

  // 3: not startable — the guard section is synchronous and startability is
  // checked FIRST, before any collaborator is touched. DOM-free because the
  // assertion is "this fake was never called at all", which a DOM test
  // cannot express any more precisely than "the screen didn't change".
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

  // 4 / #1 (double start): the window the synchronous guard closes is
  // between it being set and the first `await` inside the guarded section —
  // invisible from outside except by holding that first `await` open with a
  // Deferred and firing a second intent into the gap. No DOM equivalent
  // exists for this any more (see this file's header and `App.test.tsx`'s
  // "App state machine (U9)" comment: the Space-bar path that used to open
  // this window through the DOM was removed by owner decision).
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

  // 7: the stop-ordering invariant that keeps `.txt`/`.srt` from being
  // written empty — `engine.stopLive()` must RESOLVE before
  // `coordinator.stop()` is even called, not merely be called first. Only
  // observable by holding `stopLive` open with a Deferred and recording when
  // each side of the boundary fires; a DOM test only sees both writers
  // eventually closed, not their relative order.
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

  // 9b: the live path's null-blob branch — no recorder ever ran (or nothing
  // could be read back), so there is nothing to park. Asserted through
  // `annotation.canRun` since ticket 7 (plan 009b U5) internalized the
  // settle: it is the same fact the stopped screen reads to decide whether to
  // offer «Sprecher erkennen» ("identify speakers") at all.
  it("a live stop with no recorded audio parks nothing — the speaker action stays unavailable", async () => {
    const { controller } = makeController();
    await controller.start({ mode: "record", language: "de", startable: true });
    // default readRecordedAudioImpl resolves null

    await controller.stop();

    expect(controller.getSnapshot().annotation.canRun).toBe(false);
    expect(controller.getSnapshot().phase).toBe("finished");
  });

  // 10: a `.webm` that was written but cannot be read back is a `degraded`
  // report, not a run-ending failure (#10 is now structural, not a rule to
  // remember — see the controller's `#readRecordedAudio` doc comment).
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

  // 11b: coordinator.start() rejecting in record mode, with a deferred fake
  // — proves the rejection is caught even when it doesn't settle
  // synchronously with the call.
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

  // Plan 009 U3 step 5, record mode: the mic-denial branch — the only one of
  // the six teardown branches with no test until now. Nothing was acquired
  // (`getUserMedia` itself is what threw), so `capture.start` is never
  // reached at all.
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

  // O1 (ticket 5's IOU, this ticket's D1): every existing "phase is idle
  // after a failed start" assertion above runs on a controller that was
  // ALREADY 'idle', so it is vacuous against `#publish({ phase: 'idle' })`
  // (`start()`, right after the guard) — deleting that line leaves every one
  // of them green. This one first drives the controller to 'finished' (a
  // full start-then-stop), THEN fails a start, so it can only pass if that
  // line actually runs: without it the phase would stay 'finished', which is
  // exactly the bug this line prevents — a mic denial after an earlier
  // recording rendering the previous session's stopped screen instead of
  // 'ready' + the mic-denied screen.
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

// --- The speaker pass and its run token (#7) -----------------------------

/**
 * The `-sprecher.*` export target. A real `writeSpeakerTranscripts` runs
 * against this — it is not mocked, so "the stale pass wrote nothing" is
 * asserted where the files would actually land, and `block()` holds a write
 * open the way a long transcript does on a real disk.
 */
function fakeWritableSink(): {
  sink: FileSink;
  opened: string[];
  block: () => () => void;
  /** The last write's full text per opened name — a fresh entry replaces the previous one, the same way a real truncating re-open does. Lets a test assert a rewrite REPLACED content rather than appending onto it. */
  contents: Map<string, string>;
} {
  const opened: string[] = [];
  const contents = new Map<string, string>();
  let gate: Promise<void> | null = null;
  return {
    opened,
    contents,
    block() {
      const held = deferred();
      gate = held.promise;
      return () => held.resolve();
    },
    sink: {
      kind: "live-mirror",
      name: "Testordner",
      openFile: async (name: string) => {
        opened.push(name);
        if (gate) await gate;
        const chunks: Uint8Array[] = [];
        return {
          append: async (data: Uint8Array) => {
            chunks.push(data);
            contents.set(
              name,
              new TextDecoder().decode(data instanceof Uint8Array ? concatChunks(chunks) : data),
            );
          },
          close: async () => {},
        };
      },
      readFile: () => {
        throw new Error("not used by this suite");
      },
    } as unknown as FileSink,
  };
}

/** A sink whose `openFile` always rejects — for driving `writeSpeakerTranscripts` into its own failure path. */
function fakeFailingSink(): FileSink {
  return {
    kind: "live-mirror",
    name: "Testordner",
    openFile: async () => {
      throw new Error("disk full");
    },
    readFile: () => {
      throw new Error("not used by this suite");
    },
  } as unknown as FileSink;
}

function concatChunks(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** A finished live recording with something transcribed and its audio parked — the state «Sprecher erkennen» ("identify speakers") is offered from. */
async function reachParkedAudio(overrides: Partial<SessionControllerDeps> = {}) {
  const harness = makeController(overrides);
  harness.coordinator.readRecordedAudioImpl = async () => new Blob(["recorded"]);
  await harness.controller.start({ mode: "record", language: "de", startable: true });
  harness.transcriptStore.append({ text: "Hallo Welt", startMs: 0, endMs: 900 });
  await harness.controller.stop();
  return harness;
}

const PASS_WITH_TIMELINE: PostHocRunResult = {
  rangeCount: 1,
  timeline: [{ speaker: 0, startMs: 0, endMs: 900 }],
  emptyRanges: 0,
  failedRanges: 0,
};

describe("annotate() — the speaker pass", () => {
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
    expect(output.opened).toEqual(["transkript-sprecher.txt", "transkript-sprecher.srt"]);
  });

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
});

/**
 * Ticket #18 (SD-2): a rename made in `SpeakerView` must reach the exported
 * `-sprecher.*` files, not just the on-screen turns — those files were
 * already written (post-hoc, once) by the time a rename can happen, so
 * honoring the promise means rewriting them.
 */
describe("renameSpeaker()", () => {
  it("a rename after a completed pass rewrites both speaker files with the new name", async () => {
    const output = fakeWritableSink();
    const { controller, coordinator } = await reachParkedAudio({
      runPass: async () => PASS_WITH_TIMELINE,
    });
    coordinator.sink = output.sink;

    await controller.annotate();
    expect(output.opened).toEqual(["transkript-sprecher.txt", "transkript-sprecher.srt"]);
    expect(output.contents.get("transkript-sprecher.txt")).toContain("Sprecher 1: Hallo Welt");

    controller.renameSpeaker(0, "Anna");
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Re-opened (truncating), not merely appended alongside the first write.
    expect(output.opened).toEqual([
      "transkript-sprecher.txt",
      "transkript-sprecher.srt",
      "transkript-sprecher.txt",
      "transkript-sprecher.srt",
    ]);
    expect(output.contents.get("transkript-sprecher.txt")).toContain("Anna: Hallo Welt");
    expect(output.contents.get("transkript-sprecher.txt")).not.toContain("Sprecher 1:");
    expect(output.contents.get("transkript-sprecher.srt")).toContain("Anna: Hallo Welt");
  });

  // Bug fix: a failed rewrite write must reach the user, not just the console.
  it("a rename whose rewrite write fails reports TRANSCRIPT_WRITE_FAILED, without throwing", async () => {
    const { controller, coordinator, onProblem } = await reachParkedAudio({
      runPass: async () => PASS_WITH_TIMELINE,
    });
    coordinator.sink = fakeWritableSink().sink; // used only for the initial write from annotate()
    await controller.annotate();

    coordinator.sink = fakeFailingSink();
    expect(() => controller.renameSpeaker(0, "Anna")).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(onProblem).toHaveBeenCalledWith(problemOf("TRANSCRIPT_WRITE_FAILED"));
  });

  it("the rewrite REPLACES the file rather than doubling its content onto the end", async () => {
    const output = fakeWritableSink();
    const { controller, coordinator } = await reachParkedAudio({
      runPass: async () => PASS_WITH_TIMELINE,
    });
    coordinator.sink = output.sink;
    await controller.annotate();

    controller.renameSpeaker(0, "Anna");
    await new Promise((resolve) => setTimeout(resolve, 0));

    const txt = output.contents.get("transkript-sprecher.txt")!;
    // A doubled/appended write would contain the line twice.
    expect(txt.match(/Hallo Welt/g)).toHaveLength(1);
  });

  it("renaming before any pass has produced a timeline records the name but writes nothing (SpeakerView only mounts once aligned is set)", async () => {
    const output = fakeWritableSink();
    const { controller, coordinator } = await reachParkedAudio({});
    coordinator.sink = output.sink;

    controller.renameSpeaker(0, "Anna");
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(output.opened).toEqual([]);
  });

  it("rapid renames never overlap on the files: one rewrite at a time, a queued re-run carries the newest name", async () => {
    const output = fakeWritableSink();
    const { controller, coordinator } = await reachParkedAudio({
      runPass: async () => PASS_WITH_TIMELINE,
    });
    coordinator.sink = output.sink;
    await controller.annotate();
    expect(output.opened).toHaveLength(2);

    // A controlled input fires per keystroke: three renames land while the
    // first rewrite is still inside its (held) open().
    const release = output.block();
    controller.renameSpeaker(0, "A");
    controller.renameSpeaker(0, "An");
    controller.renameSpeaker(0, "Anna");
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Only ONE rewrite may be in flight — overlapping truncating rewrites of
    // the same files would let an older write commit last.
    expect(output.opened).toHaveLength(4);

    release();
    await vi.waitFor(() => expect(output.opened).toHaveLength(6));
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Exactly one coalesced follow-up ran (not one per keystroke), with the latest name.
    expect(output.opened).toHaveLength(6);
    expect(output.contents.get("transkript-sprecher.txt")).toContain("Anna: Hallo Welt");
    expect(output.contents.get("transkript-sprecher.srt")).toContain("Anna: Hallo Welt");
  });

  it("a rename whose run is superseded mid-write leaves the new session's annotation state untouched (no unhandled rejection)", async () => {
    const output = fakeWritableSink();
    const { controller, coordinator, onProblem } = await reachParkedAudio({
      runPass: async () => PASS_WITH_TIMELINE,
    });
    coordinator.sink = output.sink;
    await controller.annotate();
    expect(output.opened).toHaveLength(2);

    const release = output.block();
    controller.renameSpeaker(0, "Anna"); // starts the rewrite; its open() is now held
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(output.opened).toHaveLength(4); // the rewrite's own open really started

    // A NEW recording begins while the rewrite is still in flight.
    await controller.start({ mode: "record", language: "de", startable: true });

    release();
    await new Promise((resolve) => setTimeout(resolve, 0));

    // The new session's own speaker stage is untouched by the stale rewrite.
    expect(controller.getSnapshot().annotation.status).toBe("idle");
    expect(controller.getSnapshot().annotation.aligned).toBeNull();
    // A superseded run is not a failure — nothing is reported for it.
    expect(onProblem).not.toHaveBeenCalledWith(problemOf("TRANSCRIPT_WRITE_FAILED"));
  });
});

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
