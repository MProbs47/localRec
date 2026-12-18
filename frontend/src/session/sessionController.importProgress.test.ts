/** Ticket 86: import progress `processing.ranges`, fed by the real `postHocRun` callbacks. */
import { describe, expect, it } from "vitest";
import { postHocRun } from "./postHocRun";
import { fakeSource } from "./postHocRun.harness";
import { makeController } from "./sessionController.harness";

describe("importAudio() — Range progress", () => {
  it("publishes processing.ranges as done of total while the Ranges are transcribed, and nothing before the count is known", async () => {
    const { source } = fakeSource([], 3);
    const { controller, engine, coordinator } = makeController({
      runPass: postHocRun,
      openSource: async () => source,
    });
    const rangesNow = () => controller.getSnapshot().processing.ranges ?? null;

    const seenWhileTranscribing: unknown[] = [];
    engine.transcribeFileImpl = async () => {
      seenWhileTranscribing.push(rangesNow());
      return [];
    };
    let seenAtTeardown: unknown = "not reached";
    coordinator.onStop = () => {
      seenAtTeardown = rangesNow();
    };

    const pending = controller.importAudio(new Blob(["audio"]), "de");
    expect(rangesNow()).toBeNull();
    await pending;

    expect(seenWhileTranscribing).toEqual([
      { done: 0, total: 3 },
      { done: 1, total: 3 },
      { done: 2, total: 3 },
    ]);
    expect(seenAtTeardown).toEqual({ done: 3, total: 3 });
  });
});
