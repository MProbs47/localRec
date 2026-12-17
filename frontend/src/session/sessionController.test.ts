/**
 * `SessionController`'s store mechanics, `attach()`/`detach()` and the
 * output-target intents (`chooseOutputTarget`/`probeMicrophone`).
 *
 * Every collaborator is a hand-built fake injected through the constructor —
 * no `vi.mock`, no DOM. Fakes expose `Impl`/`on...` hooks so a test can hold
 * a call open (a `Deferred`) to pin an ordering or a race.
 */
import { describe, expect, it, vi } from "vitest";
import { problemOf } from "../diagnostics/problem";
import type { FileSink } from "../output/fileSink";
import type { RecorderHandle, RecorderStarter } from "./recordingCoordinator";
import {
  FakeCapture,
  FakeCoordinator,
  fakeMediaStream,
  fakeSink,
  makeController,
} from "./sessionController.harness";
import { START_RECORD } from "./sessionController.pass.harness";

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
});

describe("chooseOutputTarget", () => {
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
// The same disagreement (`App.test.tsx:1293`: a chosen live-mirror folder, a
// fallback sink on the coordinator) is observed at the end of `start()`.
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

describe("ports — the recorder starter and the level meter", () => {
  /** A coordinator that keeps the `RecorderStarter` it was started with, so a test can run it. */
  class StarterKeepingCoordinator extends FakeCoordinator {
    starter: RecorderStarter | null = null;
    override async start(startRecorder: RecorderStarter): Promise<void> {
      this.starter = startRecorder;
      return super.start(startRecorder);
    }
  }

  it("the recorder starter hands the capture's mixed stream and the chunk sink to the recorder", async () => {
    const coordinator = new StarterKeepingCoordinator();
    const handle: RecorderHandle = { stop: () => {} };
    const startRecorder = vi.fn(() => handle);
    const harness = makeController({ createCoordinator: () => coordinator, startRecorder });
    const mixed = fakeMediaStream(1).stream;
    harness.capture.recordStream = mixed;
    await harness.controller.start(START_RECORD);
    const onChunk = vi.fn();

    const started = coordinator.starter?.(onChunk);

    expect(started).toBe(handle);
    expect(startRecorder).toHaveBeenCalledWith(mixed, { onChunk });
  });

  it("a recorder that throws becomes a transcript-only Recording, not a failed start", async () => {
    const coordinator = new StarterKeepingCoordinator();
    const harness = makeController({
      createCoordinator: () => coordinator,
      startRecorder: () => {
        throw new Error("MediaRecorder unsupported");
      },
    });
    harness.capture.recordStream = fakeMediaStream(1).stream;

    const outcome = await harness.controller.start(START_RECORD);

    expect(outcome).toBe("started");
    expect(coordinator.starter?.(() => {})).toBeNull();
    expect(harness.onProblem).not.toHaveBeenCalled();
  });

  it("getLevel reads the capture's current level each time", () => {
    class LevelCapture extends FakeCapture {
      level = 0;
      override getLevel = (): number => this.level;
    }
    const capture = new LevelCapture();
    const { controller } = makeController({ createCapture: () => capture });

    capture.level = 0.42;
    expect(controller.getLevel()).toBe(0.42);
    capture.level = 0.1;
    expect(controller.getLevel()).toBe(0.1);
  });
});

describe("collectDownloads()", () => {
  const download = new Map([["transkript.txt", new Blob(["x"])]]);

  it("is empty while the coordinator holds no sink", async () => {
    const { controller } = makeController();

    expect((await controller.collectDownloads()).size).toBe(0);
  });

  it("asks a fallback sink for its downloads", async () => {
    const { controller, coordinator } = makeController();
    coordinator.sink = {
      ...fakeSink("fallback", undefined),
      collectDownloads: async () => download,
    } as unknown as FileSink;

    expect(await controller.collectDownloads()).toBe(download);
  });

  it("asks a degraded live mirror for its fallback downloads, and a healthy one for none", async () => {
    const { controller, coordinator } = makeController();
    const mirror = (degraded: boolean) =>
      ({
        ...fakeSink("live-mirror", "Folder"),
        degraded,
        collectFallbackDownloads: async () => download,
      }) as unknown as FileSink;

    coordinator.sink = mirror(true);
    expect(await controller.collectDownloads()).toBe(download);
    coordinator.sink = mirror(false);
    expect((await controller.collectDownloads()).size).toBe(0);
  });
});
