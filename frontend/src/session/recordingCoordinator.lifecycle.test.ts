import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileSink } from "../output/fileSink";
import { findCrashCandidates } from "../storage/recovery";
import { FakeSink, makeHarness, resetClock } from "./recordingCoordinator.harness";

beforeEach(() => {
  resetClock();
});
afterEach(() => {
  vi.restoreAllMocks();
});

// --- U1: explicit lifecycle aggregate (plan 005) ---------------------------

describe("RecordingCoordinator lifecycle (U1)", () => {
  it("exposes an explicit phase across the lifecycle", async () => {
    const h = makeHarness();
    expect(h.coordinator.phase).toBe("idle");
    await h.coordinator.start(h.recorder.start);
    expect(h.coordinator.phase).toBe("active");
    await h.coordinator.stop();
    expect(h.coordinator.phase).toBe("stopped");
  });

  it("rejects a re-entrant start fired during the createSink gap — one session, one recorder (#1)", async () => {
    // Hold createSink open so a second start() lands in the async gap that the
    // old `#active` boolean left unguarded (it was only set true AFTER awaits).
    let openSink!: (s: FileSink) => void;
    const gate = new Promise<FileSink>((resolve) => {
      openSink = resolve;
    });
    const sink = new FakeSink();
    const h = makeHarness({ createSink: () => gate });

    const first = h.coordinator.start(h.recorder.start);
    const second = h.coordinator.start(h.recorder.start); // TOCTOU window
    expect(h.coordinator.phase).toBe("starting");
    openSink(sink);
    await Promise.all([first, second]);

    expect(h.createSink).toHaveBeenCalledTimes(1);
    expect(h.coordinator.phase).toBe("active");
    const candidates = await findCrashCandidates(h.store);
    expect(candidates).toHaveLength(1); // exactly one session, not two
  });

  it("starts recording even when the wake lock rejects — optional durability is never a hard failure (#8)", async () => {
    const h = makeHarness();
    vi.mocked(h.wake.provider.request).mockRejectedValueOnce(new Error("wake lock denied"));

    await expect(h.coordinator.start(h.recorder.start)).resolves.toBeUndefined();
    expect(h.coordinator.phase).toBe("active");
    // The session is live and crash-recoverable despite the wake lock failure.
    expect(await findCrashCandidates(h.store)).toHaveLength(1);
  });

  it("rolls back to idle when start fails, so a retry can start cleanly", async () => {
    const failing = makeHarness({
      createSink: async () => {
        throw new Error("picker cancelled");
      },
    });
    await expect(failing.coordinator.start(failing.recorder.start)).rejects.toThrow(
      "picker cancelled",
    );
    expect(failing.coordinator.phase).toBe("idle");
    expect(failing.coordinator.active).toBe(false);
  });
});

/**
 * R22: a failure to persist is never silent. Both sites used to drop them —
 * the audio write was `void`-ed fire-and-forget, the segment write had an empty
 * catch — so a recording could carry on for hours while nothing was being
 * saved, and the user learned about it at the end or not at all.
 */
describe("RecordingCoordinator: persistence failures reach the caller (R22)", () => {
  it("reports a refused audio chunk while the recording continues", async () => {
    const h = makeHarness();
    await h.coordinator.start(h.recorder.start);

    const webm = h.sink.files.get("transkript.webm")!;
    const boom = new Error("the disk went away");
    webm.append = async () => {
      throw boom;
    };

    h.recorder.emit(new Blob(["audio"]));
    // `writeChunk` awaits `blob.arrayBuffer()` before appending, so the
    // rejection lands a task later, not a microtask later.
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(h.persistenceFailures).toEqual([{ what: "audio", error: boom }]);
    // The recording is NOT ended by a refused write — only reported.
    expect(h.coordinator.active).toBe(true);
  });

  it("reports a refused transcript write, and later segments still write", async () => {
    const h = makeHarness();
    await h.coordinator.start(h.recorder.start);

    const txt = h.sink.files.get("transkript.txt")!;
    const original = txt.append.bind(txt);
    const boom = new Error("write failed");
    let failNext = true;
    txt.append = async (data: Uint8Array) => {
      if (failNext) {
        failNext = false;
        throw boom;
      }
      return original(data);
    };

    await expect(
      h.coordinator.handleFinal({ text: "verloren", startMs: 0, endMs: 500 }),
    ).rejects.toBe(boom);
    expect(h.persistenceFailures).toEqual([{ what: "transcript", error: boom }]);

    // The chain is not broken by one failed write.
    await h.coordinator.handleFinal({ text: "danach", startMs: 500, endMs: 1000 });
    expect(txt.text()).toContain("danach");
  });
});

describe("RecordingCoordinator: persistence failures reach the caller (R22)", () => {
  /**
   * The third write path. The two above have reported to the caller since R22;
   * this one logged to the console and nowhere else — and it is the LAST thing
   * that happens to a recording, so "the tail was not saved" is exactly the
   * moment the user still has a chance to do something about it. A console line
   * is not a channel a user reads.
   */
  it("reports a durable flush that fails on stop, and still leaves the session recoverable", async () => {
    const h = makeHarness();
    await h.coordinator.start(h.recorder.start);
    await h.coordinator.handleFinal({ text: "letzter Satz", startMs: 0, endMs: 500 });

    const boom = new Error("IndexedDB went away");
    h.store.flush = async () => {
      throw boom;
    };
    vi.spyOn(console, "error").mockImplementation(() => {});

    await h.coordinator.stop();

    expect(h.persistenceFailures).toEqual([{ what: "transcript", error: boom }]);
    // Deliberately NOT closed: an `active` session is what `recovery.ts`
    // surfaces on the next launch, which is right when the tail could not be
    // persisted. Reporting must not change that.
    expect(await findCrashCandidates(h.store)).toHaveLength(1);
  });

  it("says nothing when everything writes", async () => {
    const h = makeHarness();
    await h.coordinator.start(h.recorder.start);
    h.recorder.emit(new Blob(["audio"]));
    await h.coordinator.handleFinal({ text: "ok", startMs: 0, endMs: 500 });
    await h.coordinator.stop();

    expect(h.persistenceFailures).toEqual([]);
  });
});

describe("RecordingCoordinator getters", () => {
  it("reports the session id and output folder name: null before start, live while recording, id cleared but name kept after stop", async () => {
    const named = Object.assign(new FakeSink(), { name: "Meetings" });
    const h = makeHarness({ createSink: async () => named });
    expect(h.coordinator.sessionId).toBeNull();
    expect(h.coordinator.outputName).toBeNull();

    await h.coordinator.start(h.recorder.start);
    expect(h.coordinator.sessionId).toBe("sess-0");
    expect(h.coordinator.outputName).toBe("Meetings");

    await h.coordinator.stop();
    expect(h.coordinator.sessionId).toBeNull();
    expect(h.coordinator.outputName).toBe("Meetings");
  });

  it("reports no output name for a sink without one (the fallback sink)", async () => {
    const h = makeHarness();
    await h.coordinator.start(h.recorder.start);

    expect(h.coordinator.outputName).toBeNull();
  });
});
