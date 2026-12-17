// Reality boundary: `new Worker(new URL(...), {type:'module'})` doesn't run
// under Vitest, so every test constructs `Engine` with injected factories —
// a fake transcription api (`vi.fn` control surface) driving a captured raw
// `message` listener (to exercise `onSegment`/the stop-ordering invariant),
// and a fake diarization api. Mirrors `liveCapture.test.ts`'s fake-structural-
// interface pattern one layer up.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TranscriptMessage } from "../worker/model/transcriptionWorkerApi";
import { buildEngine, fakeTranscriptionApi } from "./engine.harness";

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
