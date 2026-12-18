/** U12a: `RecordingCoordinator` against a real `SessionStore` (fake-indexeddb) and in-memory hardware fakes. */
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeHarness, now, resetClock, setLocalTime } from "./recordingCoordinator.harness";

beforeEach(() => {
  resetClock();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("RecordingCoordinator.start", () => {
  it("opens txt/srt/webm output, creates an active session, starts the recorder and holds the wake lock", async () => {
    const h = makeHarness();
    await h.coordinator.start(h.recorder.start);

    // One base per Run, from the LOCAL time the Run started (the harness clock: 2026-12-18 14:30).
    expect([...h.sink.files.keys()].sort()).toEqual([
      "transkript-2026-12-18-1430.srt",
      "transkript-2026-12-18-1430.txt",
      "transkript-2026-12-18-1430.webm",
    ]);
    expect(h.coordinator.active).toBe(true);

    const candidates = await h.store.listActiveSessions();
    expect(candidates.map((c) => c.id)).toEqual(["sess-0"]); // active until a clean stop

    expect(h.wake.provider.request).toHaveBeenCalledTimes(1);
    expect(h.recorder.handle.stopped).toBe(false);
    expect(h.heartbeats).toHaveLength(1);
  });

  // Fix A1: the base name is fixed, so without truncate a second recording would append onto the first one's files.
  it("(Fix A1) opens every output file with truncate:true, so a second recording cannot inherit a previous one's bytes", async () => {
    const h = makeHarness();
    await h.coordinator.start(h.recorder.start);

    expect(h.sink.openOptions.get("transkript-2026-12-18-1430.webm")).toEqual({ truncate: true });
    expect(h.sink.openOptions.get("transkript-2026-12-18-1430.txt")).toEqual({ truncate: true });
    expect(h.sink.openOptions.get("transkript-2026-12-18-1430.srt")).toEqual({ truncate: true });
  });

  it('(U20b) does not open a .webm file when startRecorder returns null — no MediaRecorder, or the import path\'s intentional "() => null"', async () => {
    const h = makeHarness();
    await h.coordinator.start(() => null);

    expect([...h.sink.files.keys()].sort()).toEqual([
      "transkript-2026-12-18-1430.srt",
      "transkript-2026-12-18-1430.txt",
    ]);
    expect(h.coordinator.active).toBe(true);

    await h.coordinator.stop();
    expect(h.sink.files.has("transkript-2026-12-18-1430.webm")).toBe(false);
  });

  it("exposes the opened sink (null before start, retained past stop for the post-hoc speaker export, U18/U21)", async () => {
    const h = makeHarness();
    expect(h.coordinator.sink).toBeNull();
    await h.coordinator.start(h.recorder.start);
    expect(h.coordinator.sink).toBe(h.sink);
    await h.coordinator.stop();
    // Sink stays usable after stop — the annotate stage writes -sprecher.* to it.
    expect(h.coordinator.sink).toBe(h.sink);
  });
});

describe("RecordingCoordinator.start", () => {
  // Plan 011, U1 step 12 (R1/R16): the file on disk IS the recording; no in-memory copy of every chunk.
  it("reads the recorded .webm back after stop, so the post-hoc pass needs no in-memory copy", async () => {
    const h = makeHarness();
    await h.coordinator.start(h.recorder.start);
    h.recorder.emit(new Blob(["erste-haelfte"]));
    h.recorder.emit(new Blob(["zweite-haelfte"]));
    await new Promise((resolve) => setTimeout(resolve, 0)); // `writeChunk` awaits arrayBuffer()

    await h.coordinator.stop();
    const audio = await h.coordinator.readRecordedAudio();

    expect(await audio!.text()).toBe("erste-haelftezweite-haelfte");
  });

  it("has nothing to read back when no recorder ever ran — a different fact from a failed read", async () => {
    const h = makeHarness();
    await h.coordinator.start(() => null); // no MediaRecorder, or the import path
    await h.coordinator.stop();

    expect(await h.coordinator.readRecordedAudio()).toBeNull();
  });

  /**
   * The tail-loss guard (#10) is now structural rather than a rule to remember:
   * a `.webm` is only committed by `close()`, and `stop()` is what closes it.
   * Reading early therefore fails loudly instead of silently handing back a
   * recording that is missing its last chunk.
   */
  it("refuses to read the recording before stop() has committed it", async () => {
    const h = makeHarness();
    await h.coordinator.start(h.recorder.start);
    h.recorder.emit(new Blob(["audio"]));
    await new Promise((resolve) => setTimeout(resolve, 0));

    await expect(h.coordinator.readRecordedAudio()).rejects.toThrow(/still open/);
  });

  it("propagates an unreadable recording rather than pretending there was none", async () => {
    const h = makeHarness();
    await h.coordinator.start(h.recorder.start);
    h.recorder.emit(new Blob(["audio"]));
    await new Promise((resolve) => setTimeout(resolve, 0));
    await h.coordinator.stop();

    const boom = new Error("the folder handle went stale");
    h.sink.readFile = async () => {
      throw boom;
    };

    // `null` would send the caller back to the in-memory copy this replaced —
    // the plan makes an unreadable handle a stop condition instead.
    await expect(h.coordinator.readRecordedAudio()).rejects.toBe(boom);
  });
});

describe("RecordingCoordinator.start", () => {
  it("rejects and stays inactive when the sink cannot be opened (picker cancelled)", async () => {
    const h = makeHarness({
      createSink: async () => {
        throw new Error("picker cancelled");
      },
    });
    await expect(h.coordinator.start(h.recorder.start)).rejects.toThrow("picker cancelled");
    expect(h.coordinator.active).toBe(false);
    // Nothing half-open: no session created, wake lock not held.
    expect(await h.store.listActiveSessions()).toEqual([]);
    expect(h.wake.provider.request).not.toHaveBeenCalled();
  });
});

describe("RecordingCoordinator.handleFinal", () => {
  it("mirrors each finalized segment into the store (monotone seq) and the txt/srt files", async () => {
    const h = makeHarness();
    await h.coordinator.start(h.recorder.start);

    await h.coordinator.handleFinal({ text: "HALLO WELT", startMs: 0, endMs: 1500 });
    await h.coordinator.handleFinal({ text: "ZWEITE ZEILE", startMs: 1500, endMs: 3000 });

    await h.store.flush(now()); // segments batch in memory until a threshold/flush
    const segments = await h.store.listSegments("sess-0");
    expect(segments.map((s) => [s.seq, s.text])).toEqual([
      [1, "HALLO WELT"],
      [2, "ZWEITE ZEILE"],
    ]);

    const txt = h.sink.files.get("transkript-2026-12-18-1430.txt")!;
    expect(txt.text()).toContain("HALLO WELT");
    expect(txt.text()).toContain("ZWEITE ZEILE");

    const srt = h.sink.files.get("transkript-2026-12-18-1430.srt")!;
    expect(srt.text()).toContain("00:00:00,000 --> 00:00:01,500");
    expect(srt.text()).toContain("HALLO WELT");
  });
});

describe("RecordingCoordinator.handleFinal", () => {
  it("stop() waits for a still-in-flight final write before closing the files", async () => {
    // Regression: handleFinal is fire-and-forget; if stop() closes the writers before draining the
    // trailing final, the export files come out empty. The slow append makes this deterministic.
    const h = makeHarness();
    await h.coordinator.start(h.recorder.start);

    const txt = h.sink.files.get("transkript-2026-12-18-1430.txt")!;
    const realAppend = txt.append.bind(txt);
    txt.append = async (data: Uint8Array) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return realAppend(data);
    };

    void h.coordinator.handleFinal({ text: "LETZTES SEGMENT", startMs: 0, endMs: 2000 }); // NOT awaited
    await h.coordinator.stop(); // must drain the pending (slow) write before closing

    expect(txt.text()).toContain("LETZTES SEGMENT");
    expect(h.sink.files.get("transkript-2026-12-18-1430.srt")!.text()).toContain("LETZTES SEGMENT");

    await h.store.flush(now());
    const segments = await h.store.listSegments("sess-0");
    expect(segments.map((s) => s.text)).toEqual(["LETZTES SEGMENT"]);
  });

  it("drops finals that arrive before start or after stop", async () => {
    const h = makeHarness();
    await h.coordinator.handleFinal({ text: "TOO EARLY", startMs: 0, endMs: 1000 });
    await h.coordinator.start(h.recorder.start);
    await h.coordinator.handleFinal({ text: "KEPT", startMs: 0, endMs: 1000 });
    await h.coordinator.stop();
    await h.coordinator.handleFinal({ text: "TOO LATE", startMs: 0, endMs: 1000 });

    const segments = await h.store.listSegments("sess-0");
    expect(segments.map((s) => s.text)).toEqual(["KEPT"]);
  });
});

describe("RecordingCoordinator audio + heartbeat", () => {
  it("appends recorder chunks to the webm file", async () => {
    const h = makeHarness();
    await h.coordinator.start(h.recorder.start);
    h.recorder.emit(new Blob([new Uint8Array([1, 2, 3, 4])]));
    h.recorder.emit(new Blob([new Uint8Array([5, 6])]));
    // Writes are async (blob.arrayBuffer) and queued one after another — let them drain.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.sink.files.get("transkript-2026-12-18-1430.webm")!.bytes()).toBe(6);
  });

  it("heartbeats the recording session on the scheduled tick", async () => {
    const h = makeHarness();
    const spy = vi.spyOn(h.store, "heartbeat");
    await h.coordinator.start(h.recorder.start);
    expect(h.heartbeats).toHaveLength(1);
    h.heartbeats[0](); // fire the scheduled heartbeat tick
    expect(spy).toHaveBeenCalledWith("sess-0", expect.any(Number));
  });
});

describe("RecordingCoordinator.stop", () => {
  it("closes writers, closes the session (no longer a crash candidate), stops the recorder and releases the wake lock", async () => {
    const h = makeHarness();
    await h.coordinator.start(h.recorder.start);
    await h.coordinator.handleFinal({ text: "X", startMs: 0, endMs: 1 });
    await h.coordinator.stop();

    expect(h.coordinator.active).toBe(false);
    for (const file of h.sink.files.values()) expect(file.closed).toBe(true);
    expect(await h.store.listActiveSessions()).toEqual([]); // clean stop → closed
    expect(h.recorder.handle.stopped).toBe(true);
    expect(h.wake.sentinels[0].released).toBe(true);
  });

  it("is idempotent", async () => {
    const h = makeHarness();
    await h.coordinator.start(h.recorder.start);
    await h.coordinator.stop();
    await expect(h.coordinator.stop()).resolves.toBeUndefined();
  });

  /**
   * Finding #2: `#audio/#txt/#srt.close()` were unguarded, so a rejecting
   * close left `#phase` stuck at `'stopping'` forever — the record button
   * bricked, since `start()`'s guard only allows `'idle'`/`'stopped'`.
   */
  it('(#2) still reaches phase "stopped" and allows a later start() when a writer close() rejects', async () => {
    const h = makeHarness();
    await h.coordinator.start(h.recorder.start);
    await h.coordinator.handleFinal({ text: "X", startMs: 0, endMs: 1 });

    const txtFile = h.sink.files.get("transkript-2026-12-18-1430.txt")!;
    txtFile.failCloseWith = new Error("commit window failed");

    await h.coordinator.stop();

    expect(h.coordinator.phase).toBe("stopped");
    // The failure reaches the existing write-failure problem channel, same as
    // the two live write paths (R22) — reusing the 'transcript' family rather
    // than inventing a new code.
    expect(h.persistenceFailures).toContainEqual({
      what: "transcript",
      error: txtFile.failCloseWith,
    });

    // The record button is not bricked: a fresh start() works.
    const h2 = h; // same coordinator instance
    await expect(h2.coordinator.start(h2.recorder.start)).resolves.toBeUndefined();
    expect(h2.coordinator.phase).toBe("active");
  });
});

describe("RecordingCoordinator.stop", () => {
  // Losing the wake lock is not a write failure and has no problem code: a
  // rejecting release must neither brick the record button nor be reported.
  it('still reaches phase "stopped" and reports nothing when the wake lock release rejects', async () => {
    const h = makeHarness();
    await h.coordinator.start(h.recorder.start);
    vi.spyOn(h.wake.sentinels[0], "release").mockRejectedValue(new Error("release refused"));

    await expect(h.coordinator.stop()).resolves.toBeUndefined();

    expect(h.coordinator.phase).toBe("stopped");
    expect(h.persistenceFailures).toEqual([]);
    expect(await h.store.listActiveSessions()).toEqual([]); // the session still closed cleanly
  });
});

describe("RecordingCoordinator — one base name per Run", () => {
  it("a second Run in the same folder a minute later writes under its own base and leaves the first Run's files byte-identical", async () => {
    const h = makeHarness();
    await h.coordinator.start(h.recorder.start);
    h.recorder.emit(new Blob(["erster-lauf-audio"]));
    await new Promise((resolve) => setTimeout(resolve, 0)); // `writeChunk` awaits arrayBuffer()
    await h.coordinator.handleFinal({ text: "ERSTER LAUF", startMs: 0, endMs: 1000 });
    await h.coordinator.stop();
    const first = ["txt", "srt", "webm"].map((ext) => `transkript-2026-12-18-1430.${ext}`);
    const firstBytes = await Promise.all(first.map(async (n) => (await h.sink.readFile(n)).text()));

    setLocalTime(14, 31);
    await h.coordinator.start(h.recorder.start);
    h.recorder.emit(new Blob(["zweiter-lauf-audio"]));
    await new Promise((resolve) => setTimeout(resolve, 0));
    await h.coordinator.handleFinal({ text: "ZWEITER LAUF", startMs: 0, endMs: 1000 });
    await h.coordinator.stop();

    expect(await Promise.all(first.map(async (n) => (await h.sink.readFile(n)).text()))).toEqual(
      firstBytes,
    );
    expect(firstBytes[0]).toContain("ERSTER LAUF");
    expect(await (await h.sink.readFile("transkript-2026-12-18-1431.txt")).text()).toContain(
      "ZWEITER LAUF",
    );
    // The read-back the speaker pass starts from is the CURRENT Run's audio.
    expect(await (await h.coordinator.readRecordedAudio())?.text()).toBe("zweiter-lauf-audio");
  });
});
