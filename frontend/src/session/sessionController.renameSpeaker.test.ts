import { describe, expect, it, vi } from "vitest";
import { problemOf } from "../diagnostics/problem";
import {
  fakeFailingSink,
  fakeWritableSink,
  flush,
  PASS_WITH_TIMELINE,
  reachParkedAudio,
  START_RECORD,
  TWO_SPEAKERS,
} from "./sessionController.pass.harness";

/**
 * Ticket #18 (SD-2): a rename made in `SpeakerView` must reach the exported
 * `-sprecher.*` files, not just the on-screen turns — those files were
 * already written (post-hoc, once) by the time a rename can happen, so
 * honoring the promise means rewriting them.
 */
describe("renameSpeaker() — rewriting the speaker files", () => {
  it("a rename after a completed pass rewrites both speaker files with the new name", async () => {
    const output = fakeWritableSink();
    const { controller, coordinator } = await reachParkedAudio({
      runPass: async () => PASS_WITH_TIMELINE,
    });
    coordinator.sink = output.sink;

    await controller.annotate();
    expect(output.opened).toEqual([
      "transkript-2026-12-18-1430-sprecher.txt",
      "transkript-2026-12-18-1430-sprecher.srt",
    ]);
    expect(output.contents.get("transkript-2026-12-18-1430-sprecher.txt")).toContain(
      "Sprecher 1: Hallo Welt",
    );

    controller.renameSpeaker(0, "Anna");
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Re-opened (truncating), not merely appended alongside the first write.
    expect(output.opened).toEqual([
      "transkript-2026-12-18-1430-sprecher.txt",
      "transkript-2026-12-18-1430-sprecher.srt",
      "transkript-2026-12-18-1430-sprecher.txt",
      "transkript-2026-12-18-1430-sprecher.srt",
    ]);
    expect(output.contents.get("transkript-2026-12-18-1430-sprecher.txt")).toContain(
      "Anna: Hallo Welt",
    );
    expect(output.contents.get("transkript-2026-12-18-1430-sprecher.txt")).not.toContain(
      "Sprecher 1:",
    );
    expect(output.contents.get("transkript-2026-12-18-1430-sprecher.srt")).toContain(
      "Anna: Hallo Welt",
    );
  });
});

describe("renameSpeaker() — a failing or replacing rewrite", () => {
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

    const txt = output.contents.get("transkript-2026-12-18-1430-sprecher.txt")!;
    // A doubled/appended write would contain the line twice.
    expect(txt.match(/Hallo Welt/g)).toHaveLength(1);
  });
});

describe("renameSpeaker()", () => {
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
    expect(output.contents.get("transkript-2026-12-18-1430-sprecher.txt")).toContain(
      "Anna: Hallo Welt",
    );
    expect(output.contents.get("transkript-2026-12-18-1430-sprecher.srt")).toContain(
      "Anna: Hallo Welt",
    );
  });
});

describe("renameSpeaker()", () => {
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

describe("renameSpeaker() — names and files across speakers and Runs", () => {
  it("renames each speaker on its own and leaves the others on the default label", async () => {
    const output = fakeWritableSink();
    const harness = await reachParkedAudio({ runPass: async () => TWO_SPEAKERS });
    harness.transcriptStore.append({ text: "Guten Tag", startMs: 900, endMs: 1800 });
    harness.coordinator.sink = output.sink;
    await harness.controller.annotate();

    harness.controller.renameSpeaker(1, "Ben");
    await flush();

    const txt = output.contents.get("transkript-2026-12-18-1430-sprecher.txt");
    expect(txt).toContain("Sprecher 1: Hallo Welt");
    expect(txt).toContain("Ben: Guten Tag");
  });

  it("a name given before the pass starts is already in the first export", async () => {
    const output = fakeWritableSink();
    const { controller, coordinator } = await reachParkedAudio({
      runPass: async () => PASS_WITH_TIMELINE,
    });
    coordinator.sink = output.sink;

    controller.renameSpeaker(0, "Anna");
    await controller.annotate();

    expect(output.contents.get("transkript-2026-12-18-1430-sprecher.txt")).toContain(
      "Anna: Hallo Welt",
    );
    expect(output.opened).toEqual([
      "transkript-2026-12-18-1430-sprecher.txt",
      "transkript-2026-12-18-1430-sprecher.srt",
    ]);
  });
});

describe("renameSpeaker() — names across Runs and without a sink", () => {
  it("a rename never survives into the next Run's speakers", async () => {
    const output = fakeWritableSink();
    const harness = await reachParkedAudio({ runPass: async () => PASS_WITH_TIMELINE });
    harness.coordinator.sink = output.sink;
    harness.controller.renameSpeaker(0, "Anna");
    await harness.controller.annotate();

    await harness.controller.start(START_RECORD);
    harness.transcriptStore.append({ text: "Zweite Aufnahme", startMs: 0, endMs: 900 });
    await harness.controller.stop();
    await harness.controller.annotate();

    expect(output.contents.get("transkript-2026-12-18-1430-sprecher.txt")).toContain(
      "Sprecher 1: Zweite Aufnahme",
    );
  });

  it("a rename with no sink writes nothing and reports nothing", async () => {
    const { controller, coordinator, onProblem } = await reachParkedAudio({
      runPass: async () => PASS_WITH_TIMELINE,
    });
    await controller.annotate();
    expect(coordinator.sink).toBeNull();

    controller.renameSpeaker(0, "Anna");
    await flush();

    expect(onProblem).not.toHaveBeenCalled();
  });
});

describe("renameSpeaker() — single-flight after a failure", () => {
  it("a failed rewrite does not block the next rename from rewriting", async () => {
    const output = fakeWritableSink();
    const { controller, coordinator, onProblem } = await reachParkedAudio({
      runPass: async () => PASS_WITH_TIMELINE,
    });
    coordinator.sink = output.sink;
    await controller.annotate();

    coordinator.sink = fakeFailingSink();
    controller.renameSpeaker(0, "Anna");
    await flush();
    coordinator.sink = output.sink;
    controller.renameSpeaker(0, "Berta");
    await flush();

    expect(onProblem).toHaveBeenCalledWith(problemOf("TRANSCRIPT_WRITE_FAILED"));
    expect(onProblem).toHaveBeenCalledTimes(1);
    expect(output.contents.get("transkript-2026-12-18-1430-sprecher.txt")).toContain(
      "Berta: Hallo Welt",
    );
  });

  it("a rename leaves the Speaker Timeline untouched", async () => {
    const { controller } = await reachParkedAudio({ runPass: async () => PASS_WITH_TIMELINE });
    await controller.annotate();
    const before = controller.getSnapshot().annotation;

    controller.renameSpeaker(0, "Anna");
    await flush();

    expect(controller.getSnapshot().annotation.aligned).toEqual(before.aligned);
  });
});
