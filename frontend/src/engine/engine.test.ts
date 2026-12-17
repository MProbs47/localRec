// Reality boundary: `new Worker(new URL(...), {type:'module'})` doesn't run
// under Vitest, so every test constructs `Engine` with injected factories —
// a fake transcription api (`vi.fn` control surface) driving a captured raw
// `message` listener (to exercise `onSegment`/the stop-ordering invariant),
// and a fake diarization api. Mirrors `liveCapture.test.ts`'s fake-structural-
// interface pattern one layer up.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDiagnosticsJournal, type DiagnosticsJournal } from "../diagnostics/journal";
import type { TranscriptMessage } from "../worker/model/transcriptionWorkerApi";
import { Engine, type EngineDeps, type WorkerLike } from "./engine";

/** A fake `WorkerLike` that captures its `message`/`error` listeners so a test can drive them directly (simulating the worker's raw `postMessage`, resp. a worker crash). */
function fakeWorker(): WorkerLike & {
  dispatch: (message: TranscriptMessage) => void;
  crash: (message?: string) => void;
  terminate: ReturnType<typeof vi.fn<() => void>>;
  removeEventListener: ReturnType<
    typeof vi.fn<(type: string, listener: (event: MessageEvent) => void) => void>
  >;
} {
  // Keyed by event type: `Engine` registers both `message` and `error`, and a
  // single-slot listener would let the later one clobber the former.
  const listeners = new Map<string, (event: MessageEvent) => void>();
  return {
    addEventListener: vi.fn((type: string, l: (event: MessageEvent) => void) => {
      listeners.set(type, l);
    }),
    removeEventListener: vi.fn(),
    terminate: vi.fn<() => void>(),
    dispatch(message: TranscriptMessage) {
      listeners.get("message")?.({ data: message } as MessageEvent);
    },
    crash(message?: string) {
      listeners.get("error")?.({ message } as unknown as MessageEvent);
    },
  };
}

interface FakeTranscriptionApi {
  initialize: ReturnType<typeof vi.fn>;
  start: ReturnType<typeof vi.fn>;
  feedAudio: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  transcribeFile: ReturnType<typeof vi.fn>;
}

function fakeTranscriptionApi(): FakeTranscriptionApi {
  return {
    initialize: vi.fn(async () => {}),
    // Comlink always hands back a Promise for a proxied async method — `start`/
    // `feedAudio` resolving synchronously-looking-`undefined` was never a real
    // shape, just an untested one (finding #10a: `Engine` used to `void` these
    // without a `.catch`, so no test ever needed them to look like a Promise).
    start: vi.fn(async () => {}),
    feedAudio: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    transcribeFile: vi.fn(async () => []),
  };
}

interface FakeDiarizationApi {
  initialize: ReturnType<typeof vi.fn>;
  beginRangedDiarization: ReturnType<typeof vi.fn>;
  segmentAndEmbedRange: ReturnType<typeof vi.fn>;
  finishDiarization: ReturnType<typeof vi.fn>;
}

function fakeDiarizationApi(): FakeDiarizationApi {
  return {
    initialize: vi.fn(async () => {}),
    beginRangedDiarization: vi.fn(async () => "run-1"),
    segmentAndEmbedRange: vi.fn(async () => {}),
    finishDiarization: vi.fn(async () => []),
  };
}

/** Builds a fully-faked `Engine` — a captured transcription worker/api and a factory for a fresh diarization worker/api per call (Engine only ever calls it once, lazily). `hasWebGpu` defaults to `() => true`: Engine's tests run under `environment: 'node'` (no real `navigator`), and the default WebGPU precheck would otherwise fail every existing `load()` test — the happy path here mirrors "WebGPU present", the common case; the precheck's own describe block below overrides it. */
function buildEngine(overrides?: {
  transcriptionApi?: FakeTranscriptionApi;
  diarizationApi?: FakeDiarizationApi;
  hasWebGpu?: () => boolean;
  diarizationWatchdogMs?: number;
  diarizationFinishWatchdogMs?: number;
  journal?: DiagnosticsJournal;
}) {
  const transcriptionWorker = fakeWorker();
  const transcriptionApi = overrides?.transcriptionApi ?? fakeTranscriptionApi();
  // Pre-create the FIRST diarization worker eagerly (mirrors the old fixed
  // `diarizationWorker` fixture — a plain unused object is harmless, and
  // tests that never call `diarizer()` still need something to assert
  // `.terminate` was never called on). Every diarization-worker CREATION
  // past the first (i.e. `#recreateDiarizationWorker` building a fresh one
  // after a stall) lazily appends a new fake — the stall-recreation tests
  // below need to tell that second worker apart from the first.
  const diarizationWorkers: ReturnType<typeof fakeWorker>[] = [fakeWorker()];
  let diarizationWorkersCreated = 0;
  const createDiarizationWorker = () => {
    let worker = diarizationWorkers[diarizationWorkersCreated];
    if (worker === undefined) {
      worker = fakeWorker();
      diarizationWorkers[diarizationWorkersCreated] = worker;
    }
    diarizationWorkersCreated += 1;
    return worker;
  };
  const diarizationApi = overrides?.diarizationApi ?? fakeDiarizationApi();

  const deps: EngineDeps = {
    createTranscriptionWorker: () => transcriptionWorker,
    wrapTranscriptionApi: () =>
      transcriptionApi as unknown as ReturnType<NonNullable<EngineDeps["wrapTranscriptionApi"]>>,
    createDiarizationWorker,
    wrapDiarizationApi: () =>
      diarizationApi as unknown as ReturnType<NonNullable<EngineDeps["wrapDiarizationApi"]>>,
    hasWebGpu: overrides?.hasWebGpu ?? (() => true),
    diarizationWatchdogMs: overrides?.diarizationWatchdogMs,
    diarizationFinishWatchdogMs: overrides?.diarizationFinishWatchdogMs,
    journal: overrides?.journal,
  };
  const engine = new Engine(deps);
  return {
    engine,
    transcriptionWorker,
    transcriptionApi,
    // Back-compat for every existing test: `diarizer()` is called at most
    // once before any stall, so "the" diarization worker is the first one
    // built — same object the old fixed-`diarizationWorker` field used to be.
    get diarizationWorker() {
      return diarizationWorkers[0];
    },
    diarizationWorkers,
    diarizationApi,
  };
}

describe("Engine readiness FSM", () => {
  it("starts absent", () => {
    const { engine } = buildEngine();
    expect(engine.getSnapshot()).toEqual({ status: "absent", progress: 0, error: null });
  });

  it("goes absent -> downloading -> ready, ticking progress via the injected initialize callback", async () => {
    const transcriptionApi = fakeTranscriptionApi();
    transcriptionApi.initialize.mockImplementation(
      async (onProgress: (fraction: number) => void) => {
        onProgress(0.25);
        onProgress(0.75);
      },
    );
    const { engine } = buildEngine({ transcriptionApi });

    engine.load();
    // Synchronous latch: status flips before the `initialize` promise settles.
    expect(engine.getSnapshot().status).toBe("downloading");

    // Let the microtask queue drain the fake `initialize` + its `.then`.
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(engine.getSnapshot()).toEqual({ status: "ready", progress: 0.75, error: null });
  });

  it("goes to failed with an error message when initialize rejects", async () => {
    const transcriptionApi = fakeTranscriptionApi();
    transcriptionApi.initialize.mockRejectedValue(new Error("boom"));
    const { engine } = buildEngine({ transcriptionApi });

    engine.load();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(engine.getSnapshot()).toEqual({ status: "failed", progress: 0, error: "boom" });
  });
});

describe("Engine readiness FSM", () => {
  // A dead worker never answers the in-flight Comlink call, so `initialize()`
  // can't reject — without the `'error'` listener the FSM stayed at
  // `downloading` 0 % forever with no error at all (the silent failure mode
  // behind the "model load stuck at 0 %" hang).
  it("goes to failed when the transcription worker itself crashes mid-load", () => {
    const transcriptionApi = fakeTranscriptionApi();
    // Never settles — mirrors a message posted into a worker that has died.
    transcriptionApi.initialize.mockImplementation(() => new Promise<void>(() => {}));
    const { engine, transcriptionWorker } = buildEngine({ transcriptionApi });

    engine.load();
    expect(engine.getSnapshot().status).toBe("downloading");

    transcriptionWorker.crash("Worker konnte nicht geladen werden");

    expect(engine.getSnapshot()).toEqual({
      status: "failed",
      progress: 0,
      error: "Transkriptions-Worker abgestürzt: Worker konnte nicht geladen werden",
    });
  });

  it("reports a worker crash without a message too", () => {
    const { engine, transcriptionWorker } = buildEngine();

    transcriptionWorker.crash();

    expect(engine.getSnapshot().status).toBe("failed");
    expect(engine.getSnapshot().error).toBe("Transkriptions-Worker abgestürzt.");
  });

  it("retries from failed by re-entering downloading", async () => {
    const transcriptionApi = fakeTranscriptionApi();
    transcriptionApi.initialize.mockRejectedValueOnce(new Error("first failure"));
    const { engine } = buildEngine({ transcriptionApi });

    engine.load();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(engine.getSnapshot().status).toBe("failed");

    transcriptionApi.initialize.mockResolvedValueOnce(undefined);
    engine.load();
    expect(engine.getSnapshot().status).toBe("downloading");
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(engine.getSnapshot().status).toBe("ready");
    expect(transcriptionApi.initialize).toHaveBeenCalledTimes(2);
  });
});

describe("Engine readiness FSM", () => {
  it("is idempotent: a second load() while downloading/ready does not call initialize again", async () => {
    const transcriptionApi = fakeTranscriptionApi();
    let resolveInit: () => void = () => {};
    transcriptionApi.initialize.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveInit = resolve;
        }),
    );
    const { engine } = buildEngine({ transcriptionApi });

    engine.load();
    engine.load(); // no-op — still downloading
    expect(transcriptionApi.initialize).toHaveBeenCalledTimes(1);

    resolveInit();
    await Promise.resolve();
    await Promise.resolve();
    expect(engine.getSnapshot().status).toBe("ready");

    engine.load(); // no-op — already ready
    expect(transcriptionApi.initialize).toHaveBeenCalledTimes(1);
  });

  it("notifies subscribers on every status/progress change", async () => {
    const transcriptionApi = fakeTranscriptionApi();
    transcriptionApi.initialize.mockImplementation(
      async (onProgress: (fraction: number) => void) => {
        onProgress(0.5);
      },
    );
    const { engine } = buildEngine({ transcriptionApi });
    const listener = vi.fn();
    engine.subscribe(listener);

    engine.load();
    // -> downloading, then the fake's synchronous `onProgress(0.5)` call
    // (a real worker's Comlink round-trip would land this asynchronously,
    // but a plain-function fake body runs synchronously up to its first
    // `await`) — at least the downloading transition has fired by here.
    expect(listener.mock.calls.length).toBeGreaterThanOrEqual(1);

    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    // downloading + progress(0.5) + ready
    expect(listener.mock.calls.length).toBeGreaterThanOrEqual(3);
  });
});

describe("Engine readiness FSM", () => {
  it("unsubscribe stops delivering notifications", () => {
    const { engine } = buildEngine();
    const listener = vi.fn();
    const unsubscribe = engine.subscribe(listener);
    unsubscribe();
    engine.load();
    expect(listener).not.toHaveBeenCalled();
  });
});

describe("Engine WebGPU precheck (security audit gap 2)", () => {
  it("goes straight to failed without ever calling initialize when WebGPU is absent", () => {
    const transcriptionApi = fakeTranscriptionApi();
    const { engine } = buildEngine({ transcriptionApi, hasWebGpu: () => false });

    engine.load();

    expect(engine.getSnapshot().status).toBe("failed");
    expect(engine.getSnapshot().error).toMatch(/WebGPU/);
    expect(transcriptionApi.initialize).not.toHaveBeenCalled();
  });

  it("still loads normally when WebGPU is present (default fake)", async () => {
    const transcriptionApi = fakeTranscriptionApi();
    const { engine } = buildEngine({ transcriptionApi, hasWebGpu: () => true });

    engine.load();
    expect(engine.getSnapshot().status).toBe("downloading");
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(engine.getSnapshot().status).toBe("ready");
  });

  it("retrying after a WebGPU-absent failure re-checks (still no worker call, since the browser hasn't changed)", () => {
    const transcriptionApi = fakeTranscriptionApi();
    const { engine } = buildEngine({ transcriptionApi, hasWebGpu: () => false });

    engine.load();
    expect(engine.getSnapshot().status).toBe("failed");
    engine.load();
    expect(engine.getSnapshot().status).toBe("failed");
    expect(transcriptionApi.initialize).not.toHaveBeenCalled();
  });
});

function useFakeTimersPerTest() {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    // Belt-and-suspenders: drop anything still scheduled before switching
    // back, then restore real timers so later describe blocks (which use
    // real `await Promise.resolve()` timing) aren't affected.
    vi.clearAllTimers();
    vi.useRealTimers();
  });
}

describe("Engine stall watchdog (security audit gap 1)", () => {
  useFakeTimersPerTest();

  it("fails with a stall message if initialize never ticks and never settles within the stall budget", () => {
    const transcriptionApi = fakeTranscriptionApi();
    // Never settles, never calls onProgress — mirrors a GPU-driver deadlock
    // (as opposed to the crash test, this one has NO worker `error` event
    // either — a true hang, not a death).
    transcriptionApi.initialize.mockImplementation(() => new Promise<void>(() => {}));
    const { engine } = buildEngine({ transcriptionApi });

    engine.load();
    expect(engine.getSnapshot().status).toBe("downloading");

    vi.advanceTimersByTime(179_999);
    expect(engine.getSnapshot().status).toBe("downloading"); // not yet — budget hasn't fully elapsed

    vi.advanceTimersByTime(1);
    expect(engine.getSnapshot().status).toBe("failed");
    expect(engine.getSnapshot().error).toMatch(/reagiert nicht mehr/);
  });

  it("a progress tick resets the stall budget — no failure as long as ticks keep coming", async () => {
    const transcriptionApi = fakeTranscriptionApi();
    let tick: ((fraction: number) => void) | undefined;
    transcriptionApi.initialize.mockImplementation(
      (onProgress: (fraction: number) => void) =>
        new Promise<void>(() => {
          tick = onProgress;
        }),
    );
    const { engine } = buildEngine({ transcriptionApi });

    engine.load();
    await vi.advanceTimersByTimeAsync(170_000);
    expect(engine.getSnapshot().status).toBe("downloading");

    tick?.(0.5); // resets the 180s window
    await vi.advanceTimersByTimeAsync(170_000);
    expect(engine.getSnapshot().status).toBe("downloading");
    expect(engine.getSnapshot().progress).toBe(0.5);

    // Now let the full budget elapse with no further tick.
    await vi.advanceTimersByTimeAsync(180_000);
    expect(engine.getSnapshot().status).toBe("failed");
  });
});

describe("Engine stall watchdog (security audit gap 1)", () => {
  useFakeTimersPerTest();

  it("does not fire the stall timer once initialize resolves first (no leaked timer, no late override)", async () => {
    const transcriptionApi = fakeTranscriptionApi();
    let resolveInit: () => void = () => {};
    transcriptionApi.initialize.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveInit = resolve;
        }),
    );
    const { engine } = buildEngine({ transcriptionApi });

    engine.load();
    resolveInit();
    await vi.advanceTimersByTimeAsync(0);
    expect(engine.getSnapshot().status).toBe("ready");

    // If the watchdog leaked, this would flip status back to 'failed'.
    await vi.advanceTimersByTimeAsync(180_000);
    expect(engine.getSnapshot().status).toBe("ready");
    expect(vi.getTimerCount()).toBe(0); // teardown-safety: nothing left pending
  });

  it("a worker crash mid-load clears the stall timer too (no leak across the crash -> failed transition)", () => {
    const transcriptionApi = fakeTranscriptionApi();
    transcriptionApi.initialize.mockImplementation(() => new Promise<void>(() => {}));
    const { engine, transcriptionWorker } = buildEngine({ transcriptionApi });

    engine.load();
    expect(engine.getSnapshot().status).toBe("downloading");

    transcriptionWorker.crash("boom");
    expect(engine.getSnapshot().status).toBe("failed");
    expect(engine.getSnapshot().error).toContain("boom");

    expect(vi.getTimerCount()).toBe(0); // the crash tore down the stall timer, nothing left pending
  });
});

describe("Engine stall watchdog (security audit gap 1)", () => {
  useFakeTimersPerTest();

  it("a stray progress tick after a stall failure does not resurrect downloading", () => {
    const transcriptionApi = fakeTranscriptionApi();
    let tick: ((fraction: number) => void) | undefined;
    transcriptionApi.initialize.mockImplementation(
      (onProgress: (fraction: number) => void) =>
        new Promise<void>(() => {
          tick = onProgress;
        }),
    );
    const { engine } = buildEngine({ transcriptionApi });

    engine.load();
    vi.advanceTimersByTime(180_000);
    expect(engine.getSnapshot().status).toBe("failed");

    tick?.(0.9); // the now-stale round-trip finally ticks after the watchdog gave up
    expect(engine.getSnapshot().status).toBe("failed");
  });
});

describe("Engine segment stream", () => {
  it("dispatches raw final messages to subscribers", () => {
    const { engine, transcriptionWorker } = buildEngine();
    const received: TranscriptMessage[] = [];
    engine.onSegment((message) => received.push(message));

    const final: TranscriptMessage = { type: "final", text: "hallo", startMs: 0, endMs: 500 };
    transcriptionWorker.dispatch(final);

    expect(received).toEqual([final]);
  });

  it("ignores non-final messages", () => {
    const { engine, transcriptionWorker } = buildEngine();
    const received: TranscriptMessage[] = [];
    engine.onSegment((message) => received.push(message));

    transcriptionWorker.dispatch({ type: "not-final" } as unknown as TranscriptMessage);

    expect(received).toEqual([]);
  });

  it("unsubscribe stops delivery", () => {
    const { engine, transcriptionWorker } = buildEngine();
    const received: TranscriptMessage[] = [];
    const unsubscribe = engine.onSegment((message) => received.push(message));
    unsubscribe();

    transcriptionWorker.dispatch({ type: "final", text: "x", startMs: 0, endMs: 1 });

    expect(received).toEqual([]);
  });

  it("delivers to multiple subscribers independently", () => {
    const { engine, transcriptionWorker } = buildEngine();
    const a: TranscriptMessage[] = [];
    const b: TranscriptMessage[] = [];
    engine.onSegment((m) => a.push(m));
    const unsubB = engine.onSegment((m) => b.push(m));

    transcriptionWorker.dispatch({ type: "final", text: "one", startMs: 0, endMs: 1 });
    unsubB();
    transcriptionWorker.dispatch({ type: "final", text: "two", startMs: 1, endMs: 2 });

    expect(a.map((m) => m.text)).toEqual(["one", "two"]);
    expect(b.map((m) => m.text)).toEqual(["one"]);
  });
});

describe("Engine live control + stop-ordering invariant", () => {
  it("startLive forwards to the transcription api", () => {
    const { engine, transcriptionApi } = buildEngine();
    engine.startLive();
    expect(transcriptionApi.start).toHaveBeenCalledTimes(1);
  });

  it("feedAudio forwards the chunk (transfer is a no-op passthrough under fakes)", () => {
    const { engine, transcriptionApi } = buildEngine();
    const chunk = new Float32Array([1, 2, 3]);
    engine.feedAudio(chunk);
    expect(transcriptionApi.feedAudio).toHaveBeenCalledTimes(1);
    expect(transcriptionApi.feedAudio.mock.calls[0][0]).toBe(chunk);
  });

  it("feedAudio is a stable bound field (usable as a bare callback)", () => {
    const { engine, transcriptionApi } = buildEngine();
    const onPcm = engine.feedAudio; // detached, as `liveCapture.start({ onPcm: engine.feedAudio })` would use it
    const chunk = new Float32Array([9]);
    onPcm(chunk);
    expect(transcriptionApi.feedAudio).toHaveBeenCalledTimes(1);
  });

  it("stopLive resolves only AFTER a trailing final posted during the worker stop has been dispatched", async () => {
    const transcriptionApi = fakeTranscriptionApi();
    const order: string[] = [];
    let dispatchTrailing: (() => void) | null = null;

    transcriptionApi.stop.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          // Simulate the worker's real ordering: the trailing `final` is
          // posted on the raw channel BEFORE Comlink's own stop() resolves.
          dispatchTrailing = () => {
            order.push("dispatched-final");
            resolve();
          };
        }),
    );

    const { engine, transcriptionWorker } = buildEngine({ transcriptionApi });
    engine.onSegment(() => order.push("onSegment-callback"));

    const stopPromise = engine.stopLive().then(() => order.push("stopLive-resolved"));

    // Fire the trailing final on the raw channel, then let the stop() promise settle.
    transcriptionWorker.dispatch({ type: "final", text: "last", startMs: 0, endMs: 1 });
    dispatchTrailing!();

    await stopPromise;

    expect(order).toEqual(["onSegment-callback", "dispatched-final", "stopLive-resolved"]);
  });
});

describe("Engine live control + stop-ordering invariant", () => {
  it("transcribeFile forwards pcm + progress and returns the api result", async () => {
    const transcriptionApi = fakeTranscriptionApi();
    const segments = [{ text: "a", startMs: 0, endMs: 1 }];
    transcriptionApi.transcribeFile.mockResolvedValue(segments);
    const { engine } = buildEngine({ transcriptionApi });

    const onProgress = vi.fn();
    const pcm = new Float32Array([1, 2]);
    const result = await engine.transcribeFile(pcm, onProgress);

    expect(result).toBe(segments);
    expect(transcriptionApi.transcribeFile).toHaveBeenCalledTimes(1);
    expect(transcriptionApi.transcribeFile.mock.calls[0][0]).toBe(pcm);
    expect(typeof transcriptionApi.transcribeFile.mock.calls[0][1]).toBe("function");
  });

  it("transcribeFile without onProgress passes undefined", async () => {
    const transcriptionApi = fakeTranscriptionApi();
    const { engine } = buildEngine({ transcriptionApi });
    await engine.transcribeFile(new Float32Array([1]));
    expect(transcriptionApi.transcribeFile.mock.calls[0][1]).toBeUndefined();
  });

  /**
   * Finding #10a: `startLive`/`feedAudio` fired their Comlink call with a
   * bare `void` — a failed `start()` became an unhandled promise rejection,
   * and the engine looked alive (status untouched) while it was actually
   * hearing nothing.
   */
  it("(#10a) a rejecting startLive surfaces the failed status, instead of an unhandled rejection", async () => {
    const transcriptionApi = fakeTranscriptionApi();
    transcriptionApi.start.mockRejectedValueOnce(new Error("worker gone"));
    const { engine } = buildEngine({ transcriptionApi });

    engine.startLive();
    await Promise.resolve();
    await Promise.resolve(); // let the rejection's .catch() run

    expect(engine.getSnapshot()).toEqual({ status: "failed", progress: 0, error: "worker gone" });
  });

  /**
   * Finding #10a: `feedAudio` fires once per audio chunk, so — unlike
   * `startLive` — a rejection is logged rather than turned into a status
   * change, and capped at once per session so a wedged worker doesn't spam
   * the console once per chunk for the rest of the recording.
   */
  it("(#10a) a rejecting feedAudio is caught and logged at most once per live session", async () => {
    const transcriptionApi = fakeTranscriptionApi();
    transcriptionApi.feedAudio.mockRejectedValue(new Error("worker gone"));
    const journal = createDiagnosticsJournal({ now: () => 0 });
    const { engine } = buildEngine({ transcriptionApi, journal });

    engine.startLive();
    engine.feedAudio(new Float32Array([1]));
    engine.feedAudio(new Float32Array([2]));
    engine.feedAudio(new Float32Array([3]));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(journal.entries()).toEqual([
      { code: "PCM_CHUNK_REJECTED", detail: "worker gone", offsetMs: 0 },
    ]);
  });
});

describe("Engine diarizer()", () => {
  it("creates the diarization worker lazily, only on first call", () => {
    const { engine, diarizationWorker } = buildEngine();
    expect(diarizationWorker.terminate).not.toHaveBeenCalled(); // sanity: not disposed yet
    // Nothing created the diarization worker until diarizer() is called —
    // verified indirectly below via dispose()'s termination count.
    engine.diarizer();
    engine.dispose();
    expect(diarizationWorker.terminate).toHaveBeenCalledTimes(1);
  });

  it("returns the same handle on repeated calls", () => {
    const { engine } = buildEngine();
    const a = engine.diarizer();
    const b = engine.diarizer();
    expect(a).toBe(b);
  });

  it("initialize proxies the progress callback through to the remote", async () => {
    const diarizationApi = fakeDiarizationApi();
    const { engine } = buildEngine({ diarizationApi });
    const onProgress = vi.fn();
    await engine.diarizer().initialize(onProgress);
    expect(diarizationApi.initialize).toHaveBeenCalledTimes(1);
    expect(typeof diarizationApi.initialize.mock.calls[0][0]).toBe("function");
  });

  it("the ranged trio forwards each range and returns the clustered timeline", async () => {
    const diarizationApi = fakeDiarizationApi();
    const timeline = [{ startMs: 0, endMs: 1, speaker: 0 }];
    diarizationApi.finishDiarization.mockResolvedValue(timeline);
    const { engine } = buildEngine({ diarizationApi });
    const diarizer = engine.diarizer();

    await diarizer.beginRangedDiarization();
    const first = new Float32Array([1, 2, 3]);
    const second = new Float32Array([4, 5, 6]);
    await diarizer.segmentAndEmbedRange("run-1", first, 0);
    await diarizer.segmentAndEmbedRange("run-1", second, 600_000);

    const options = { clustering: { mode: "auto" as const, distanceThreshold: 0.7 } };
    expect(await diarizer.finishDiarization("run-1", options)).toBe(timeline);

    expect(diarizationApi.beginRangedDiarization).toHaveBeenCalledTimes(1);
    expect(diarizationApi.segmentAndEmbedRange.mock.calls.map((call) => call[2])).toEqual([
      0, 600_000,
    ]);
    expect(diarizationApi.finishDiarization.mock.calls[0][1]).toBe(options);
  });
});

describe("Engine diarizer()", () => {
  it("transfers each range to the diarization worker, as the transcription side does", async () => {
    const diarizationApi = fakeDiarizationApi();
    const { engine } = buildEngine({ diarizationApi });
    const pcm = new Float32Array([1, 2, 3]);

    await engine.diarizer().segmentAndEmbedRange("run-1", pcm, 0);

    // The worker takes ownership — which is exactly why `postHocRun` hands the
    // second consumer a copy rather than the original.
    expect(diarizationApi.segmentAndEmbedRange.mock.calls[0][1]).toBe(pcm);
  });
});

/** Drains enough microtask turns for load()'s `.then` and the prefetch it kicks off. */
const drain = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

/**
 * Closing the airplane-mode hole: the diarization models used to arrive only
 * on the first "detect speakers" press, so a user who went offline right after
 * the Whisper download hit a raw network error with no hint that one moment
 * online would fix it. These lock in that the prefetch happens — and, just as
 * importantly, that it can never hold the app hostage (SD-3).
 */
describe("Engine diarization model prefetch", () => {
  it("fetches the diarization models once transcription is ready", async () => {
    const { engine, diarizationApi } = buildEngine();
    engine.load();
    await drain();

    expect(engine.getSnapshot().status).toBe("ready");
    expect(diarizationApi.initialize).toHaveBeenCalledTimes(1);
  });

  it("does not touch them before the download finishes", async () => {
    const transcriptionApi = fakeTranscriptionApi();
    let release: (() => void) | undefined;
    transcriptionApi.initialize.mockImplementation(
      () => new Promise<void>((r) => (release = () => r())),
    );
    const { engine, diarizationApi } = buildEngine({ transcriptionApi });

    engine.load();
    await drain();
    expect(engine.getSnapshot().status).toBe("downloading");
    expect(diarizationApi.initialize).not.toHaveBeenCalled();

    release?.();
    await drain();
    expect(diarizationApi.initialize).toHaveBeenCalledTimes(1);
  });

  it("reports ready without waiting for the prefetch to finish", async () => {
    const diarizationApi = fakeDiarizationApi();
    diarizationApi.initialize.mockImplementation(() => new Promise<void>(() => {})); // never settles
    const { engine } = buildEngine({ diarizationApi });

    engine.load();
    await drain();

    // The whole point: an optional 40 MB must not stand between the user and
    // a working record button.
    expect(engine.getSnapshot().status).toBe("ready");
  });

  it("stays ready when the prefetch fails, and says so without throwing", async () => {
    const diarizationApi = fakeDiarizationApi();
    diarizationApi.initialize.mockRejectedValue(new Error("offline"));
    const journal = createDiagnosticsJournal({ now: () => 0 });
    const { engine } = buildEngine({ diarizationApi, journal });

    engine.load();
    await drain();

    expect(engine.getSnapshot()).toEqual({ status: "ready", progress: 0, error: null });
    expect(journal.entries()).toEqual([
      { code: "MODEL_PREFETCH_FAILED", detail: "offline", offsetMs: 0 },
    ]);
  });
});

describe("Engine diarization model prefetch", () => {
  it("does not prefetch when the download itself failed", async () => {
    const transcriptionApi = fakeTranscriptionApi();
    transcriptionApi.initialize.mockRejectedValue(new Error("nope"));
    const { engine, diarizationApi } = buildEngine({ transcriptionApi });

    engine.load();
    await drain();

    expect(engine.getSnapshot().status).toBe("failed");
    expect(diarizationApi.initialize).not.toHaveBeenCalled();
  });

  it("prefetches at most once, even across a retried load()", async () => {
    const { engine, diarizationApi } = buildEngine();
    engine.load();
    await drain();
    engine.load(); // idempotent no-op while ready — must not stack a second download
    await drain();

    expect(diarizationApi.initialize).toHaveBeenCalledTimes(1);
  });

  it("leaves the lazy diarizer() handle intact — the prefetch reuses it, never a second worker", async () => {
    const { engine, diarizationWorker } = buildEngine();
    engine.load();
    await drain();

    engine.dispose();
    expect(diarizationWorker.terminate).toHaveBeenCalledTimes(1);
  });
});

describe("Engine dispose()", () => {
  it("terminates the transcription worker unconditionally", () => {
    const { engine, transcriptionWorker } = buildEngine();
    engine.dispose();
    expect(transcriptionWorker.terminate).toHaveBeenCalledTimes(1);
    // Both listeners Engine attaches (`message` + `error`) come back off.
    expect(transcriptionWorker.removeEventListener.mock.calls.map(([type]) => type)).toEqual([
      "message",
      "error",
    ]);
  });

  it("does NOT terminate the diarization worker if diarizer() was never called", () => {
    const { engine, diarizationWorker } = buildEngine();
    engine.dispose();
    expect(diarizationWorker.terminate).not.toHaveBeenCalled();
  });

  it("terminates the diarization worker if diarizer() was called", () => {
    const { engine, diarizationWorker } = buildEngine();
    engine.diarizer();
    engine.dispose();
    expect(diarizationWorker.terminate).toHaveBeenCalledTimes(1);
  });
});

/**
 * R20, "no phase waits forever". The diarization worker had neither an error
 * listener nor a stall watchdog, so a crash or a GPU-driver deadlock left the
 * speaker step spinning its dots indefinitely — which, over a three-hour run,
 * is indistinguishable from "still working".
 */
describe("Engine: the diarization worker cannot hang forever (R20)", () => {
  it("rejects a step that never answers, instead of leaving it pending", async () => {
    const diarizationApi = fakeDiarizationApi();
    diarizationApi.segmentAndEmbedRange.mockImplementation(() => new Promise(() => {})); // never settles
    const { engine } = buildEngine({ diarizationApi, diarizationWatchdogMs: 20 });

    await expect(
      engine.diarizer().segmentAndEmbedRange("run-1", new Float32Array(4), 0),
    ).rejects.toThrow();
  });

  it("does not fire during a step that answers in time", async () => {
    const diarizationApi = fakeDiarizationApi();
    diarizationApi.segmentAndEmbedRange.mockImplementation(
      () => new Promise((resolve) => setTimeout(resolve, 5)),
    );
    const { engine } = buildEngine({ diarizationApi, diarizationWatchdogMs: 200 });
    const diarizer = engine.diarizer();

    // A whole multi-range run at the healthy cadence must pass untouched — a
    // watchdog that fires during normal work is worse than none.
    for (let i = 0; i < 5; i++) {
      await expect(
        diarizer.segmentAndEmbedRange("run-1", new Float32Array(4), i * 600_000),
      ).resolves.toBeUndefined();
    }
  });

  it("rejects every in-flight step when the worker dies outright", async () => {
    const diarizationApi = fakeDiarizationApi();
    diarizationApi.finishDiarization.mockImplementation(() => new Promise(() => {}));
    const { engine, diarizationWorker } = buildEngine({
      diarizationApi,
      diarizationWatchdogMs: 60_000,
    });

    const pending = engine
      .diarizer()
      .finishDiarization("run-1", { clustering: { mode: "auto", distanceThreshold: 0.5 } });
    diarizationWorker.crash("diarization worker died");

    await expect(pending).rejects.toThrow("diarization worker died");
  });

  it("rejects an in-flight step when the engine is disposed under it", async () => {
    const diarizationApi = fakeDiarizationApi();
    diarizationApi.segmentAndEmbedRange.mockImplementation(() => new Promise(() => {}));
    const { engine } = buildEngine({ diarizationApi, diarizationWatchdogMs: 60_000 });

    const pending = engine.diarizer().segmentAndEmbedRange("run-1", new Float32Array(4), 0);
    engine.dispose();

    await expect(pending).rejects.toThrow();
  });
});

describe("Engine: the diarization worker cannot hang forever (R20)", () => {
  /**
   * Finding #10b: `dispose()` used to reject in-flight callers by calling
   * `#onDiarizationError(new Event('error'))` — that handler reads
   * `event.message`, undefined for a plain `Event`, so it fell through to
   * the generic, UNTRANSLATED fallback message rather than the same
   * localized `t('annotation.workerRecreated')` string `#recreateDiarizationWorker`
   * already uses for its own deliberate teardown.
   */
  it("(#10b) dispose rejects in-flight diarization callers with the localized workerRecreated message, not the generic crash-error fallback", async () => {
    const diarizationApi = fakeDiarizationApi();
    diarizationApi.segmentAndEmbedRange.mockImplementation(() => new Promise(() => {}));
    const { engine } = buildEngine({ diarizationApi, diarizationWatchdogMs: 60_000 });

    const pending = engine.diarizer().segmentAndEmbedRange("run-1", new Float32Array(4), 0);
    engine.dispose();

    // The known-good literal `strings.de.ts` gives `annotation.workerRecreated`
    // (the test env's active locale) — the SAME message `#recreateDiarizationWorker`
    // already uses for its own deliberate teardown, per finding #10b.
    await expect(pending).rejects.toThrow(
      "Die Sprechererkennung wurde nach einem Hänger neu gestartet — dieser Durchgang ist abgebrochen. Nochmals versuchen.",
    );
  });
});

/**
 * P1 code-review follow-up on the R20 watchdog (plan 011, U11): the Comlink
 * call the watchdog races against is NOT cancellable, so losing the race
 * only stops the CALLER from waiting — the worker keeps computing. Without
 * the fixes below, a retry could start a SECOND inference on the SAME worker
 * while the first was still running: `App.tsx` used to clear its in-flight
 * flag ("no concurrent passes on one ORT session") in a `finally`, the
 * instant the watchdog rejected. Every retry after that first stall would
 * keep re-entering the exact same wedged worker, doomed to fail identically.
 */
describe("Engine: a diarization stall busies the worker and forces a fresh one (P1 follow-up)", () => {
  it("refuses a second run while a step is genuinely still in flight", async () => {
    const diarizationApi = fakeDiarizationApi();
    diarizationApi.segmentAndEmbedRange.mockImplementation(() => new Promise(() => {})); // still computing
    // A budget long enough that the watchdog is NOT what ends this test — the
    // point here is the live worker, not the stall path.
    const { engine } = buildEngine({ diarizationApi, diarizationWatchdogMs: 60_000 });
    const diarizer = engine.diarizer();

    void diarizer.segmentAndEmbedRange("run-1", new Float32Array(4), 0);
    await Promise.resolve();

    // This is the invariant the old `App.tsx` in-flight flag's comment named:
    // never two inferences against one live ORT session.
    // Localised (see `annotation.workerBusy`): matched on the German copy the
    // user actually sees, not on an English sentence that no longer exists.
    await expect(diarizer.beginRangedDiarization()).rejects.toThrow(/abgebrochenen Durchgang/);
  });

  it("terminates the wedged worker on a stall and builds a fresh one on the next diarizer() call", async () => {
    const diarizationApi = fakeDiarizationApi();
    diarizationApi.segmentAndEmbedRange.mockImplementation(() => new Promise(() => {})); // never settles
    const { engine, diarizationWorkers } = buildEngine({
      diarizationApi,
      diarizationWatchdogMs: 20,
    });

    await expect(
      engine.diarizer().segmentAndEmbedRange("run-1", new Float32Array(4), 0),
    ).rejects.toThrow();

    // The stall must have terminated the FIRST worker outright — racing the
    // call against a timer alone never stops it from computing.
    expect(diarizationWorkers).toHaveLength(1);
    expect(diarizationWorkers[0].terminate).toHaveBeenCalledTimes(1);

    // The cached handle was dropped too, so the next diarizer() call must
    // construct a brand-new worker rather than reuse the wedged one.
    engine.diarizer();
    expect(diarizationWorkers).toHaveLength(2);
    expect(diarizationWorkers[1]).not.toBe(diarizationWorkers[0]);
    expect(diarizationWorkers[1].terminate).not.toHaveBeenCalled();
  });
});

describe("Engine: a diarization stall busies the worker and forces a fresh one (P1 follow-up)", () => {
  /**
   * The half of this fix that is easy to get backwards. Terminating the worker
   * is what MAKES a retry safe — the session the busy flag was protecting no
   * longer exists — so the stall must leave the user able to try again. An
   * earlier version of this fix kept the flag set after termination, reasoning
   * that nothing can prove the abandoned GPU work stopped. The consequence was
   * that the abandoned Comlink promise could never settle, so the flag would
   * never clear, and ONE stall would refuse speaker detection until a page
   * reload. That is the same defect with a politer message.
   */
  it("lets the user retry after a stall, on the fresh worker", async () => {
    const diarizationApi = fakeDiarizationApi();
    // Never settles: exactly the real case, where `terminate()` sends no
    // closing message and the abandoned call can never answer.
    diarizationApi.segmentAndEmbedRange.mockImplementation(() => new Promise(() => {}));
    const { engine } = buildEngine({ diarizationApi, diarizationWatchdogMs: 20 });

    await expect(
      engine.diarizer().segmentAndEmbedRange("run-1", new Float32Array(4), 0),
    ).rejects.toThrow();

    // The retry button must work. `beginRangedDiarization`'s default fake
    // resolves — a still-set busy flag would reject here instead.
    await expect(engine.diarizer().beginRangedDiarization()).resolves.toBe("run-1");
  });

  it("a worker crash also frees the lock, so a retry is possible after one too", async () => {
    const diarizationApi = fakeDiarizationApi();
    diarizationApi.segmentAndEmbedRange.mockImplementation(() => new Promise(() => {}));
    const { engine, diarizationWorkers } = buildEngine({
      diarizationApi,
      diarizationWatchdogMs: 60_000,
    });
    const diarizer = engine.diarizer();

    const pending = diarizer.segmentAndEmbedRange("run-1", new Float32Array(4), 0);
    await Promise.resolve();
    diarizationWorkers[0].crash("diarization worker died");
    await expect(pending).rejects.toThrow("diarization worker died");

    await expect(engine.diarizer().beginRangedDiarization()).resolves.toBe("run-1");
  });
});

/**
 * Code-review finding on the same diff: `finishDiarization` (whole-recording
 * clustering, KTD6) was racing against the PER-RANGE watchdog budget, though
 * that budget's own doc comment reasons only about a per-range segment+embed
 * step. Clustering scales far worse (measured ~25 s at 4000 segments in a
 * container, and the shape of the algorithm is roughly cubic in segment
 * count) — the shared 15-minute budget was never obviously right for it.
 */
describe("Engine: finishDiarization gets its own, larger watchdog budget", () => {
  it("does not use the per-range budget: an answer that would blow the per-range budget still resolves under the finish budget", async () => {
    const diarizationApi = fakeDiarizationApi();
    const timeline = [{ startMs: 0, endMs: 1, speaker: 0 }];
    // Answers later than the (tiny, test-only) per-range budget, but well
    // inside the (larger, test-only) finish budget.
    diarizationApi.finishDiarization.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve(timeline), 30)),
    );
    const { engine } = buildEngine({
      diarizationApi,
      diarizationWatchdogMs: 10, // would have fired well before the 30 ms answer
      diarizationFinishWatchdogMs: 200,
    });

    await expect(
      engine
        .diarizer()
        .finishDiarization("run-1", { clustering: { mode: "auto", distanceThreshold: 0.5 } }),
    ).resolves.toBe(timeline);
  });

  it("still fires its own watchdog when clustering itself stalls past the finish budget", async () => {
    const diarizationApi = fakeDiarizationApi();
    diarizationApi.finishDiarization.mockImplementation(() => new Promise(() => {})); // never settles
    const { engine } = buildEngine({
      diarizationApi,
      diarizationWatchdogMs: 60_000, // large — must not be what fires here
      diarizationFinishWatchdogMs: 20,
    });

    await expect(
      engine
        .diarizer()
        .finishDiarization("run-1", { clustering: { mode: "auto", distanceThreshold: 0.5 } }),
    ).rejects.toThrow();
  });
});

/**
 * Characterisation of the defaults `Engine` falls back to when a port is not
 * injected. `Worker` is stubbed with a recording class (restored after every
 * test) — the real `new Worker(new URL(...), {type:'module'})` cannot run here,
 * so only the construction contract and the Comlink hand-off are pinned, not a
 * real worker round-trip.
 */
class StubWorker {
  static instances: StubWorker[] = [];
  readonly addEventListener = vi.fn();
  readonly removeEventListener = vi.fn();
  readonly terminate = vi.fn();
  readonly postMessage = vi.fn();
  constructor(
    readonly url: URL,
    readonly options: WorkerOptions,
  ) {
    StubWorker.instances.push(this);
  }
}

describe("Engine default ports (no injected factories)", () => {
  beforeEach(() => {
    StubWorker.instances = [];
    vi.stubGlobal("Worker", StubWorker);
    vi.stubGlobal("navigator", { gpu: {} });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("creates the transcription worker eagerly as a module worker, and no diarization worker yet", () => {
    new Engine();

    expect(StubWorker.instances).toHaveLength(1);
    expect(StubWorker.instances[0].url.pathname).toMatch(/worker\/transcription\.worker\.ts$/);
    expect(StubWorker.instances[0].options).toEqual({ type: "module" });
  });

  it("creates the diarization worker lazily from its own entry point, as a module worker", () => {
    const engine = new Engine();
    engine.diarizer();

    expect(StubWorker.instances).toHaveLength(2);
    expect(StubWorker.instances[1].url.pathname).toMatch(/diarization\/diarization\.worker\.ts$/);
    expect(StubWorker.instances[1].options).toEqual({ type: "module" });
  });
});

describe("Engine default ports: the Comlink hand-off and teardown", () => {
  beforeEach(() => {
    StubWorker.instances = [];
    vi.stubGlobal("Worker", StubWorker);
    vi.stubGlobal("navigator", { gpu: {} });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("drives the transcription worker over Comlink: load() posts an initialize call to it", () => {
    const engine = new Engine();
    engine.load();

    expect(engine.getSnapshot().status).toBe("downloading");
    expect(StubWorker.instances[0].postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "APPLY", path: ["initialize"] }),
      expect.anything(),
    );
  });

  it("drives the diarization worker over Comlink: initialize() posts to the second worker only", () => {
    const engine = new Engine();
    void engine.diarizer().initialize(() => {});

    expect(StubWorker.instances[1].postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "APPLY", path: ["initialize"] }),
      expect.anything(),
    );
    expect(StubWorker.instances[0].postMessage).not.toHaveBeenCalled();
  });

  it("terminates both default workers on dispose", () => {
    const engine = new Engine();
    engine.diarizer();
    engine.dispose();

    expect(StubWorker.instances[0].terminate).toHaveBeenCalledTimes(1);
    expect(StubWorker.instances[1].terminate).toHaveBeenCalledTimes(1);
  });
});

describe("Engine default WebGPU probe (no injected hasWebGpu)", () => {
  const engineWithStubbedBrowser = (navigatorValue: unknown) => {
    vi.stubGlobal(
      "Worker",
      class {
        addEventListener() {}
        removeEventListener() {}
        terminate() {}
        postMessage() {}
      },
    );
    vi.stubGlobal("navigator", navigatorValue);
    return new Engine();
  };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("starts downloading when navigator.gpu exists", () => {
    const engine = engineWithStubbedBrowser({ gpu: {} });
    engine.load();
    expect(engine.getSnapshot().status).toBe("downloading");
  });

  it("fails with the WebGPU message when navigator has no gpu", () => {
    const engine = engineWithStubbedBrowser({});
    engine.load();
    expect(engine.getSnapshot().status).toBe("failed");
    expect(engine.getSnapshot().error).toMatch(/WebGPU/);
  });

  it("fails with the WebGPU message when there is no navigator at all", () => {
    const engine = engineWithStubbedBrowser(undefined);
    engine.load();
    expect(engine.getSnapshot().status).toBe("failed");
    expect(engine.getSnapshot().error).toMatch(/WebGPU/);
  });
});

describe("Engine load(): a settlement after the stall watchdog already failed it", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("a late resolve neither revives the engine nor starts the diarization prefetch", async () => {
    const transcriptionApi = fakeTranscriptionApi();
    let resolveInit: (() => void) | undefined;
    transcriptionApi.initialize.mockImplementation(
      () => new Promise<void>((r) => (resolveInit = () => r())),
    );
    const { engine, diarizationApi } = buildEngine({ transcriptionApi });

    engine.load();
    vi.advanceTimersByTime(180_000);
    const stalled = engine.getSnapshot();
    expect(stalled.status).toBe("failed");

    resolveInit?.();
    await vi.advanceTimersByTimeAsync(0);

    expect(engine.getSnapshot()).toBe(stalled);
    expect(diarizationApi.initialize).not.toHaveBeenCalled();
  });

  it("a late rejection does not overwrite the stall message", async () => {
    const transcriptionApi = fakeTranscriptionApi();
    let rejectInit: ((error: Error) => void) | undefined;
    transcriptionApi.initialize.mockImplementation(
      () => new Promise<void>((_, r) => (rejectInit = r)),
    );
    const { engine } = buildEngine({ transcriptionApi });

    engine.load();
    vi.advanceTimersByTime(180_000);
    const stalled = engine.getSnapshot();

    rejectInit?.(new Error("too late"));
    await vi.advanceTimersByTimeAsync(0);

    expect(engine.getSnapshot()).toBe(stalled);
    expect(stalled.error).not.toContain("too late");
  });
});

describe("Engine: rejections that are not Error instances", () => {
  it("load() publishes a non-Error rejection of initialize as its string form", async () => {
    const transcriptionApi = fakeTranscriptionApi();
    transcriptionApi.initialize.mockRejectedValueOnce("plain failure");
    const { engine } = buildEngine({ transcriptionApi });

    engine.load();
    await Promise.resolve();
    await Promise.resolve();

    expect(engine.getSnapshot()).toEqual({ status: "failed", progress: 0, error: "plain failure" });
  });

  it("startLive() publishes a non-Error rejection of start as its string form", async () => {
    const transcriptionApi = fakeTranscriptionApi();
    transcriptionApi.start.mockRejectedValueOnce("plain failure");
    const { engine } = buildEngine({ transcriptionApi });

    engine.startLive();
    await Promise.resolve();
    await Promise.resolve();

    expect(engine.getSnapshot()).toEqual({ status: "failed", progress: 0, error: "plain failure" });
  });
});

describe("Engine diarization worker: failure paths around the prefetch and the handle", () => {
  it("a failed prefetch leaves the lazy path to report the error: status stays ready, a later initialize() hits the remote again", async () => {
    const diarizationApi = fakeDiarizationApi();
    diarizationApi.initialize.mockRejectedValueOnce(new Error("offline"));
    const { engine } = buildEngine({ diarizationApi });

    engine.load();
    await drain();
    expect(engine.getSnapshot()).toEqual({ status: "ready", progress: 0, error: null });

    diarizationApi.initialize.mockRejectedValueOnce(new Error("still offline"));
    await expect(engine.diarizer().initialize(() => {})).rejects.toThrow("still offline");
    expect(diarizationApi.initialize).toHaveBeenCalledTimes(2);
    expect(engine.getSnapshot().status).toBe("ready");
  });

  it("does not prefetch a second time when a later load() reaches ready again after a crash", async () => {
    const { engine, transcriptionWorker, diarizationApi } = buildEngine();

    engine.load();
    await drain();
    transcriptionWorker.crash("died");
    expect(engine.getSnapshot().status).toBe("failed");

    engine.load();
    await drain();

    expect(engine.getSnapshot().status).toBe("ready");
    expect(diarizationApi.initialize).toHaveBeenCalledTimes(1);
  });
});

describe("Engine diarization worker: crash message fallback and a stale handle after dispose()", () => {
  it("rejects an in-flight step with the generic crash message when the error event carries none", async () => {
    const diarizationApi = fakeDiarizationApi();
    diarizationApi.segmentAndEmbedRange.mockImplementation(() => new Promise(() => {}));
    const { engine, diarizationWorker } = buildEngine({
      diarizationApi,
      diarizationWatchdogMs: 60_000,
    });

    const pending = engine.diarizer().segmentAndEmbedRange("run-1", new Float32Array(4), 0);
    diarizationWorker.crash();

    await expect(pending).rejects.toThrow("diarization worker crashed");
  });

  it("a stall on a handle kept past dispose() fails the step without terminating the disposed worker again", async () => {
    const diarizationApi = fakeDiarizationApi();
    diarizationApi.segmentAndEmbedRange.mockImplementation(() => new Promise(() => {}));
    const { engine, diarizationWorkers } = buildEngine({
      diarizationApi,
      diarizationWatchdogMs: 20,
    });
    const staleHandle = engine.diarizer();
    engine.dispose();

    await expect(
      staleHandle.segmentAndEmbedRange("run-1", new Float32Array(4), 0),
    ).rejects.toThrow();

    expect(diarizationWorkers[0].terminate).toHaveBeenCalledTimes(1);
    engine.diarizer();
    expect(diarizationWorkers).toHaveLength(2);
  });
});

describe("Engine diarization model prefetch: progress", () => {
  it("swallows the prefetch's progress ticks — the snapshot never moves for them", async () => {
    const diarizationApi = fakeDiarizationApi();
    diarizationApi.initialize.mockImplementation(async (onProgress: (fraction: number) => void) => {
      onProgress(0.5);
    });
    const { engine } = buildEngine({ diarizationApi });

    engine.load();
    for (let i = 0; i < 5; i++) await Promise.resolve();

    expect(diarizationApi.initialize).toHaveBeenCalledTimes(1);
    expect(engine.getSnapshot()).toEqual({ status: "ready", progress: 0, error: null });
  });
});
