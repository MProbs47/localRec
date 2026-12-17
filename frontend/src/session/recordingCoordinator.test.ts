/**
 * U12a: the recording lifecycle wiring. Exercises `RecordingCoordinator`'s
 * ordering/persistence/output logic against a real `SessionStore`
 * (fake-indexeddb) plus in-memory fakes for the hardware edges (sink files,
 * recorder, wake lock) — the same Reality boundary the subsystems document.
 */
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppendableFile, FileSink } from "../output/fileSink";
import {
  WakeLockController,
  type WakeLockProviderLike,
  type WakeLockSentinelLike,
} from "../runtime/wakeLock";
import { findCrashCandidates } from "../storage/recovery";
import { SessionStore } from "../storage/sessionStore";
import { type RecorderHandle, RecordingCoordinator } from "./recordingCoordinator";

// --- Fakes -----------------------------------------------------------------

class FakeFile implements AppendableFile {
  readonly chunks: Uint8Array[] = [];
  closed = false;
  /** When set, `close()` rejects with this error instead of settling closed — models a real commit-window failure (finding #2). */
  failCloseWith: Error | null = null;
  async append(data: Uint8Array): Promise<void> {
    // A real FileSystemWritableFileStream throws once closed — model that so a
    // write racing past close() is a hard failure here, not a silent success.
    if (this.closed) throw new Error("append after close");
    this.chunks.push(data);
  }
  async close(): Promise<void> {
    if (this.failCloseWith) throw this.failCloseWith;
    this.closed = true;
  }
  text(): string {
    return this.chunks.map((c) => new TextDecoder().decode(c)).join("");
  }
  bytes(): number {
    return this.chunks.reduce((n, c) => n + c.byteLength, 0);
  }
}

class FakeSink implements FileSink {
  readonly kind = "fallback" as const;
  readonly files = new Map<string, FakeFile>();
  /** The `options` each name was last opened with — lets tests verify Fix A1's truncate:true without touching fileSink.ts's real sinks. */
  readonly openOptions = new Map<string, { truncate?: boolean } | undefined>();
  async openFile(name: string, options?: { truncate?: boolean }): Promise<AppendableFile> {
    this.openOptions.set(name, options);
    const existing = this.files.get(name);
    if (existing) return existing;
    const file = new FakeFile();
    this.files.set(name, file);
    return file;
  }
  async readFile(name: string): Promise<Blob> {
    const file = this.files.get(name);
    if (!file) throw new Error(`no such file: ${name}`);
    // Only a CLOSED file has committed bytes — same rule the real sinks follow,
    // modelled here so a read-before-stop fails in tests too.
    if (!file.closed) throw new Error(`still open: ${name}`);
    return new Blob(file.chunks as BlobPart[]);
  }
}

class FakeSentinel implements WakeLockSentinelLike {
  released = false;
  async release(): Promise<void> {
    this.released = true;
  }
}

function fakeWakeLock() {
  const sentinels: FakeSentinel[] = [];
  const provider: WakeLockProviderLike = {
    request: vi.fn(async () => {
      const s = new FakeSentinel();
      sentinels.push(s);
      return s;
    }),
  };
  return { controller: new WakeLockController(provider), sentinels, provider };
}

/** A fake recorder that exposes its `onChunk` so tests can push audio blobs. */
function fakeRecorder() {
  const handle: RecorderHandle & { stopped: boolean } = {
    stopped: false,
    stop() {
      this.stopped = true;
    },
  };
  let onChunk: ((b: Blob) => void) | null = null;
  const start = (cb: (b: Blob) => void): RecorderHandle => {
    onChunk = cb;
    return handle;
  };
  return { start, handle, emit: (b: Blob) => onChunk?.(b) };
}

// --- Harness ---------------------------------------------------------------

let dbCounter = 0;
let clock = 1000;
const now = () => (clock += 1000);

interface Harness {
  coordinator: RecordingCoordinator;
  sink: FakeSink;
  store: SessionStore;
  wake: ReturnType<typeof fakeWakeLock>;
  recorder: ReturnType<typeof fakeRecorder>;
  heartbeats: Array<() => void>;
  createSink: ReturnType<typeof vi.fn>;
  persistenceFailures: { what: "audio" | "transcript"; error: unknown }[];
}

function makeHarness(overrides: { createSink?: () => Promise<FileSink> } = {}): Harness {
  const sink = new FakeSink();
  const store = new SessionStore({ dbName: `coord-db-${dbCounter++}` });
  const wake = fakeWakeLock();
  const recorder = fakeRecorder();
  const heartbeats: Array<() => void> = [];
  let idSeq = 0;
  const createSink = vi.fn(overrides.createSink ?? (async () => sink));
  const persistenceFailures: { what: "audio" | "transcript"; error: unknown }[] = [];

  const coordinator = new RecordingCoordinator({
    createSink,
    sessionStore: store,
    wakeLock: wake.controller,
    now,
    newSessionId: () => `sess-${idSeq++}`,
    heartbeatIntervalMs: 15_000,
    setIntervalImpl: (handler) => {
      heartbeats.push(handler);
      return heartbeats.length; // 1-based fake id
    },
    clearIntervalImpl: () => {},
    onPersistenceFailure: (failure) => persistenceFailures.push(failure),
  });

  return { coordinator, sink, store, wake, recorder, heartbeats, createSink, persistenceFailures };
}

beforeEach(() => {
  clock = 1000;
});
afterEach(() => {
  vi.restoreAllMocks();
});

// --- Tests -----------------------------------------------------------------

describe("RecordingCoordinator.start", () => {
  it("opens txt/srt/webm output, creates an active session, starts the recorder and holds the wake lock", async () => {
    const h = makeHarness();
    await h.coordinator.start(h.recorder.start);

    expect([...h.sink.files.keys()].sort()).toEqual([
      "transkript.srt",
      "transkript.txt",
      "transkript.webm",
    ]);
    expect(h.coordinator.active).toBe(true);

    const candidates = await findCrashCandidates(h.store);
    expect(candidates.map((c) => c.id)).toEqual(["sess-0"]); // active until a clean stop

    expect(h.wake.provider.request).toHaveBeenCalledTimes(1);
    expect(h.recorder.handle.stopped).toBe(false);
    expect(h.heartbeats).toHaveLength(1);
  });

  /**
   * Fix A1: `#base` is fixed (`DEFAULT_BASE_NAME`), not per-session-unique, so
   * without an explicit truncate a second recording into the same
   * folder/fallback would append onto the first recording's files. For the
   * `.webm` that reads back the WRONG recording (see `readRecordedAudio`'s
   * doc); for `.txt`/`.srt` it produces two transcripts in one file with
   * nothing marking the seam. All three truncate, so what carries this base
   * name belongs to the recording that just ran.
   */
  it("(Fix A1) opens every output file with truncate:true, so a second recording cannot inherit a previous one's bytes", async () => {
    const h = makeHarness();
    await h.coordinator.start(h.recorder.start);

    expect(h.sink.openOptions.get("transkript.webm")).toEqual({ truncate: true });
    expect(h.sink.openOptions.get("transkript.txt")).toEqual({ truncate: true });
    expect(h.sink.openOptions.get("transkript.srt")).toEqual({ truncate: true });
  });

  it('(U20b) does not open a .webm file when startRecorder returns null — no MediaRecorder, or the import path\'s intentional "() => null"', async () => {
    const h = makeHarness();
    await h.coordinator.start(() => null);

    expect([...h.sink.files.keys()].sort()).toEqual(["transkript.srt", "transkript.txt"]);
    expect(h.coordinator.active).toBe(true);

    await h.coordinator.stop();
    expect(h.sink.files.has("transkript.webm")).toBe(false);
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
  /**
   * Plan 011, U1 step 12 (R1/R16). The caller used to assemble the post-hoc
   * input from every recorder chunk it had teed into an array — for a four hour
   * session, the whole recording in memory for the whole run, which is exactly
   * the allocation the ranged design removes everywhere else. The bytes are
   * already on disk; the file IS the recording.
   */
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
    expect(await findCrashCandidates(h.store)).toEqual([]);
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

    const txt = h.sink.files.get("transkript.txt")!;
    expect(txt.text()).toContain("HALLO WELT");
    expect(txt.text()).toContain("ZWEITE ZEILE");

    const srt = h.sink.files.get("transkript.srt")!;
    expect(srt.text()).toContain("00:00:00,000 --> 00:00:01,500");
    expect(srt.text()).toContain("HALLO WELT");
  });
});

describe("RecordingCoordinator.handleFinal", () => {
  it("stop() waits for a still-in-flight final write before closing the files", async () => {
    // Regression: the App wires handleFinal fire-and-forget (a worker message)
    // and then stops. The worker's trailing `final` (often the whole short
    // recording) is exactly this in-flight write. If stop() closes the writers
    // before draining it, the export files come out empty even though the .webm
    // and the on-screen transcript are fine. A deliberately slow txt append
    // (a real macrotask) makes this deterministic: the text can only be present
    // if stop() genuinely awaited the pending write rather than racing it.
    const h = makeHarness();
    await h.coordinator.start(h.recorder.start);

    const txt = h.sink.files.get("transkript.txt")!;
    const realAppend = txt.append.bind(txt);
    txt.append = async (data: Uint8Array) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return realAppend(data);
    };

    void h.coordinator.handleFinal({ text: "LETZTES SEGMENT", startMs: 0, endMs: 2000 }); // NOT awaited
    await h.coordinator.stop(); // must drain the pending (slow) write before closing

    expect(txt.text()).toContain("LETZTES SEGMENT");
    expect(h.sink.files.get("transkript.srt")!.text()).toContain("LETZTES SEGMENT");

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
    // writeChunk is async (blob.arrayBuffer) — let microtasks drain.
    await Promise.resolve();
    await Promise.resolve();
    expect(h.sink.files.get("transkript.webm")!.bytes()).toBe(6);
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
    expect(await findCrashCandidates(h.store)).toEqual([]); // clean stop → closed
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

    const txtFile = h.sink.files.get("transkript.txt")!;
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
    expect(await findCrashCandidates(h.store)).toEqual([]); // the session still closed cleanly
  });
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

/** The file a sink opened under `name`; fails the test with a clear message instead of a non-null assertion. */
function openedFile(sink: FakeSink, name: string): FakeFile {
  const file = sink.files.get(name);
  if (!file) throw new Error(`not opened: ${name}`);
  return file;
}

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

describe("RecordingCoordinator custom baseName", () => {
  it("names the output files after the baseName and reads the recording back from it", async () => {
    const sink = new FakeSink();
    const recorder = fakeRecorder();
    const coordinator = new RecordingCoordinator({
      createSink: async () => sink,
      sessionStore: new SessionStore({ dbName: `coord-db-${dbCounter++}` }),
      baseName: "mitschrift",
      setIntervalImpl: () => 1,
      clearIntervalImpl: () => {},
    });
    await coordinator.start(recorder.start);
    recorder.emit(new Blob(["klang"]));
    await new Promise((resolve) => setTimeout(resolve, 0));
    await coordinator.stop();

    expect([...sink.files.keys()].sort()).toEqual([
      "mitschrift.srt",
      "mitschrift.txt",
      "mitschrift.webm",
    ]);
    const audio = await coordinator.readRecordedAudio();
    expect(await audio?.text()).toBe("klang");
  });
});

describe("RecordingCoordinator with only the required deps", () => {
  it("falls back to Date.now, crypto.randomUUID, a 15 s window interval and runs without a wake lock", async () => {
    const stored = { handler: null as (() => void) | null, ms: 0, cleared: null as number | null };
    vi.stubGlobal("window", {
      setInterval: (handler: () => void, ms: number) => {
        stored.handler = handler;
        stored.ms = ms;
        return 42;
      },
      clearInterval: (id: number) => {
        stored.cleared = id;
      },
    });
    vi.spyOn(Date, "now").mockReturnValue(7777);
    const uuid = "11111111-2222-3333-4444-555555555555";
    vi.spyOn(crypto, "randomUUID").mockReturnValue(uuid);
    try {
      const store = new SessionStore({ dbName: `coord-db-${dbCounter++}` });
      const heartbeat = vi.spyOn(store, "heartbeat");
      const coordinator = new RecordingCoordinator({
        createSink: async () => new FakeSink(),
        sessionStore: store,
      });

      await coordinator.start(() => null);
      expect(coordinator.sessionId).toBe(uuid);
      expect((await store.getSession(uuid))?.createdAt).toBe(7777);
      expect(stored.ms).toBe(15_000);

      stored.handler?.();
      expect(heartbeat).toHaveBeenCalledWith(uuid, 7777);

      await coordinator.stop();
      expect(stored.cleared).toBe(42);
      expect(coordinator.phase).toBe("stopped");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("RecordingCoordinator without a persistence-failure handler", () => {
  it("carries on silently when audio, transcript, close and flush all fail", async () => {
    const sink = new FakeSink();
    const store = new SessionStore({ dbName: `coord-db-${dbCounter++}` });
    const recorder = fakeRecorder();
    const coordinator = new RecordingCoordinator({
      createSink: async () => sink,
      sessionStore: store,
      wakeLock: null,
      setIntervalImpl: () => 1,
      clearIntervalImpl: () => {},
    });
    await coordinator.start(recorder.start);

    const boom = new Error("disk refused");
    openedFile(sink, "transkript.webm").append = async () => {
      throw boom;
    };
    recorder.emit(new Blob(["audio"]));
    await new Promise((resolve) => setTimeout(resolve, 0));

    openedFile(sink, "transkript.txt").append = async () => {
      throw boom;
    };
    await expect(coordinator.handleFinal({ text: "x", startMs: 0, endMs: 1 })).rejects.toBe(boom);

    openedFile(sink, "transkript.srt").failCloseWith = boom;
    store.flush = async () => {
      throw boom;
    };
    await expect(coordinator.stop()).resolves.toBeUndefined();
    expect(coordinator.phase).toBe("stopped");
  });
});

describe("RecordingCoordinator re-entrancy", () => {
  it("ignores a second start() while a recording is active", async () => {
    const h = makeHarness();
    await h.coordinator.start(h.recorder.start);
    await h.coordinator.start(h.recorder.start);

    expect(h.createSink).toHaveBeenCalledTimes(1);
    expect(h.heartbeats).toHaveLength(1);
    expect(h.coordinator.sessionId).toBe("sess-0");
    expect(h.coordinator.phase).toBe("active");
  });

  it("does nothing on stop() when no recording was ever started", async () => {
    const h = makeHarness();
    await expect(h.coordinator.stop()).resolves.toBeUndefined();

    expect(h.coordinator.phase).toBe("idle");
    expect(h.wake.provider.request).not.toHaveBeenCalled();
    expect(await h.coordinator.readRecordedAudio()).toBeNull();
    expect(h.persistenceFailures).toEqual([]);
  });

  it("refuses start() and drops finals while a stop() is still closing the files", async () => {
    const h = makeHarness();
    await h.coordinator.start(h.recorder.start);
    const txt = openedFile(h.sink, "transkript.txt");
    let releaseClose!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    const realClose = txt.close.bind(txt);
    txt.close = async () => {
      await gate;
      return realClose();
    };

    const stopping = h.coordinator.stop();
    await Promise.resolve();
    expect(h.coordinator.phase).toBe("stopping");
    await h.coordinator.start(h.recorder.start);
    await h.coordinator.handleFinal({ text: "TOO LATE", startMs: 0, endMs: 1 });
    expect(h.createSink).toHaveBeenCalledTimes(1);
    expect(h.coordinator.phase).toBe("stopping");

    releaseClose();
    await stopping;
    expect(h.coordinator.phase).toBe("stopped");
    expect(await h.store.listSegments("sess-0")).toEqual([]);
  });
});

describe("RecordingCoordinator session leftovers", () => {
  it("starts a fresh session after stop: new id, seq restarts, and the old recording is no longer read back", async () => {
    const sinks: FakeSink[] = [];
    const h = makeHarness({
      createSink: async () => {
        const next = new FakeSink();
        sinks.push(next);
        return next;
      },
    });
    await h.coordinator.start(h.recorder.start);
    await h.coordinator.handleFinal({ text: "ERSTE", startMs: 0, endMs: 1 });
    await h.coordinator.stop();

    await h.coordinator.start(() => null); // transcript-only second recording
    await h.coordinator.handleFinal({ text: "ZWEITE", startMs: 0, endMs: 1 });
    await h.coordinator.stop();
    await h.store.flush(now());

    expect(h.coordinator.sink).toBe(sinks[1]);
    expect(await h.coordinator.readRecordedAudio()).toBeNull();
    const first = await h.store.listSegments("sess-0");
    const second = await h.store.listSegments("sess-1");
    expect(first.map((s) => [s.seq, s.text])).toEqual([[1, "ERSTE"]]);
    expect(second.map((s) => [s.seq, s.text])).toEqual([[1, "ZWEITE"]]);
  });
});

describe("RecordingCoordinator.start: rollback after the recorder began", () => {
  it("stops the recorder, closes the opened files and clears the session id when creating the Session Record fails", async () => {
    const h = makeHarness();
    vi.spyOn(h.store, "createSession").mockRejectedValueOnce(new Error("IndexedDB unavailable"));

    await expect(h.coordinator.start(h.recorder.start)).rejects.toThrow("IndexedDB unavailable");

    expect(h.coordinator.phase).toBe("idle");
    expect(h.recorder.handle.stopped).toBe(true);
    expect(h.coordinator.sessionId).toBeNull();
    for (const name of ["transkript.txt", "transkript.srt", "transkript.webm"]) {
      expect(openedFile(h.sink, name).closed).toBe(true);
    }
    expect(h.heartbeats).toHaveLength(0);
    expect(h.wake.provider.request).not.toHaveBeenCalled();
  });

  it("stops the recorder when the audio file cannot be opened", async () => {
    const h = makeHarness();
    const openFile = h.sink.openFile.bind(h.sink);
    vi.spyOn(h.sink, "openFile").mockImplementation(async (name, options) => {
      if (name.endsWith(".webm")) throw new Error("disk full");
      return openFile(name, options);
    });

    await expect(h.coordinator.start(h.recorder.start)).rejects.toThrow("disk full");

    expect(h.coordinator.phase).toBe("idle");
    expect(h.recorder.handle.stopped).toBe(true);
    expect(h.coordinator.sessionId).toBeNull();
    expect(openedFile(h.sink, "transkript.txt").closed).toBe(true);
    expect(openedFile(h.sink, "transkript.srt").closed).toBe(true);
  });
});

describe("RecordingCoordinator.start: rollback order and its own failures", () => {
  it("stops the recorder before it closes the files", async () => {
    const h = makeHarness();
    vi.spyOn(h.store, "createSession").mockRejectedValueOnce(new Error("IndexedDB unavailable"));
    const names = ["transkript.txt", "transkript.srt", "transkript.webm"];
    let closedAtStop: boolean[] = [];
    vi.spyOn(h.recorder.handle, "stop").mockImplementation(() => {
      closedAtStop = names.map((name) => openedFile(h.sink, name).closed);
    });

    await expect(h.coordinator.start(h.recorder.start)).rejects.toThrow("IndexedDB unavailable");

    expect(closedAtStop).toEqual([false, false, false]);
    expect(names.map((name) => openedFile(h.sink, name).closed)).toEqual([true, true, true]);
  });

  it("rejects with the start failure, not with a failure of the rollback itself", async () => {
    const h = makeHarness();
    vi.spyOn(h.store, "createSession").mockImplementationOnce(async () => {
      openedFile(h.sink, "transkript.webm").failCloseWith = new Error("close refused");
      throw new Error("IndexedDB unavailable");
    });

    await expect(h.coordinator.start(h.recorder.start)).rejects.toThrow("IndexedDB unavailable");

    expect(h.coordinator.phase).toBe("idle");
    expect(h.recorder.handle.stopped).toBe(true);
    expect(openedFile(h.sink, "transkript.srt").closed).toBe(true);
    expect(openedFile(h.sink, "transkript.txt").closed).toBe(true);
  });

  it("starts a fresh Recording Session on the retry", async () => {
    const h = makeHarness();
    vi.spyOn(h.store, "createSession").mockRejectedValueOnce(new Error("IndexedDB unavailable"));
    await expect(h.coordinator.start(h.recorder.start)).rejects.toThrow("IndexedDB unavailable");

    await expect(h.coordinator.start(h.recorder.start)).resolves.toBeUndefined();

    expect(h.coordinator.phase).toBe("active");
    expect(h.coordinator.sessionId).toBe("sess-1");
  });
});
