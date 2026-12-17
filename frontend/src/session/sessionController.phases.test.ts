import { describe, expect, it, vi } from "vitest";
import type { PostHocRunResult } from "./postHocRun";
import { deferred, fakeMediaStream, makeController } from "./sessionController.harness";
import { flush, passWith, START_MEETING, START_RECORD } from "./sessionController.pass.harness";

describe("phase preconditions — start() and importAudio()", () => {
  it("start() while recording is rejected and touches no collaborator", async () => {
    const getUserMedia = vi.fn(async () => fakeMediaStream(1).stream);
    const { controller, capture, coordinator, transcriptStore } = makeController({ getUserMedia });
    await controller.start(START_RECORD);
    transcriptStore.resetCalls = 0;

    const outcome = await controller.start(START_RECORD);

    expect(outcome).toBe("rejected");
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(capture.startCalls).toHaveLength(1);
    expect(coordinator.startCalls).toBe(1);
    expect(transcriptStore.resetCalls).toBe(0);
    expect(controller.getSnapshot().phase).toBe("recording");
  });

  it("start() and importAudio() while a meeting Recording is processing are refused", async () => {
    const held = deferred<PostHocRunResult>();
    const runPass = vi.fn(() => held.promise);
    const { controller, coordinator, transcriptStore } = makeController({ runPass });
    coordinator.readRecordedAudioImpl = async () => new Blob(["meeting"]);
    await controller.start(START_MEETING);
    await controller.stop();
    expect(controller.getSnapshot().phase).toBe("processing");
    transcriptStore.resetCalls = 0;

    const outcome = await controller.start(START_RECORD);
    await controller.importAudio(new Blob(["other"]), "de");

    expect(outcome).toBe("rejected");
    expect(runPass).toHaveBeenCalledTimes(1);
    expect(transcriptStore.resetCalls).toBe(0);
    held.resolve(passWith());
    await flush();
  });
});

describe("phase preconditions — a failed import and a repeat import", () => {
  // Pinned as is: nothing in the controller leaves 'failed' except a new
  // controller, so a failed import blocks start() and importAudio() for good.
  it("after a failed import, start() is rejected and importAudio() does nothing", async () => {
    const runPass = vi.fn(async () => {
      throw new Error("unreadable");
    });
    const { controller } = makeController({ runPass });
    await controller.importAudio(new Blob(["bad"]), "de");
    expect(controller.getSnapshot().phase).toBe("failed");

    const outcome = await controller.start(START_RECORD);
    await controller.importAudio(new Blob(["again"]), "de");

    expect(outcome).toBe("rejected");
    expect(runPass).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().phase).toBe("failed");
  });

  it("importAudio() from idle and from finished is accepted and resets the transcript each time", async () => {
    const runPass = vi.fn(async () => passWith());
    const { controller, transcriptStore } = makeController({ runPass });

    await controller.importAudio(new Blob(["one"]), "de");
    await controller.importAudio(new Blob(["two"]), "en");

    expect(runPass).toHaveBeenCalledTimes(2);
    expect(transcriptStore.resetCalls).toBe(2);
    expect(controller.getSnapshot().phase).toBe("finished");
  });
});

describe("phase preconditions — stop()", () => {
  it("stop() while idle is a no-op: nothing stopped, nothing published but busy", async () => {
    const { controller, capture, coordinator, engine } = makeController();
    const phases: string[] = [];
    controller.subscribe(() => phases.push(controller.getSnapshot().phase));

    await controller.stop();

    expect(capture.stopCalls).toBe(0);
    expect(coordinator.stopCalls).toBe(0);
    expect(engine.stopLiveCalls).toBe(0);
    expect(phases.every((phase) => phase === "idle")).toBe(true);
    expect(controller.getSnapshot().busy).toBe(false);
  });

  it("a second stop() once the Recording is finished does nothing", async () => {
    const { controller, capture, coordinator, engine } = makeController();
    await controller.start(START_RECORD);
    await controller.stop();

    await controller.stop();

    expect(capture.stopCalls).toBe(1);
    expect(coordinator.stopCalls).toBe(1);
    expect(engine.stopLiveCalls).toBe(1);
    expect(controller.getSnapshot().phase).toBe("finished");
  });
});

describe("phase preconditions — stop() while processing and the live drain", () => {
  it("stop() while a meeting Recording is processing, or after its post-hoc pass failed, does nothing", async () => {
    const held = deferred<PostHocRunResult>();
    const { controller, capture, coordinator } = makeController({ runPass: () => held.promise });
    coordinator.readRecordedAudioImpl = async () => new Blob(["meeting"]);
    await controller.start(START_MEETING);
    await controller.stop();
    const stopsBefore = capture.stopCalls;

    await controller.stop();
    held.reject(new Error("unreadable"));
    await flush();
    await controller.stop();

    expect(controller.getSnapshot().phase).toBe("failed");
    expect(capture.stopCalls).toBe(stopsBefore);
    expect(coordinator.stopCalls).toBe(1);
  });

  it("while the live drain runs the Recording is finished and finalizing, then finalizing clears", async () => {
    const gate = deferred<void>();
    const { controller, engine } = makeController();
    await controller.start(START_RECORD);
    engine.stopLiveImpl = () => gate.promise;

    const stopping = controller.stop();
    const during = controller.getSnapshot();
    gate.resolve();
    await stopping;

    expect([during.phase, during.finalizing]).toEqual(["finished", true]);
    expect(controller.getSnapshot().finalizing).toBe(false);
  });
});
