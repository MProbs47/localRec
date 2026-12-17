// @vitest-environment jsdom
/**
 * U1 (`docs/agents/tdd.md`, plan 009b — "Uhr injizieren, Flake beseitigen"):
 * `App.test.tsx` now renders with a `silentClock` whose `now()` never
 * advances and whose `setInterval` never schedules a real callback — that
 * removes the last automatic execution of App's three view-clock effects
 * (recording/annotation/import duration), and with it the flake those real
 * timers used to cause outside `act()`. It also removes the only coverage
 * those effects had, since no assertion in that file ever read a timer
 * display. This file is the oracle for the effects themselves, driven
 * through the same `AppProps.clock` seam via a small, fully controllable
 * fake clock (manual `now()`, a captured interval handler instead of a real
 * timer — no `vi.useFakeTimers()`; see `runtime/clock.ts`'s header for why a
 * suite-wide fake-timer approach is rejected here).
 *
 * **The mechanism used to distinguish resume vs. reset (recording clock vs.
 * annotation/import clocks, see `docs/plans/2026-08-11-…009b…md` §6 U1,
 * correction r1):** each clock effect's dependency array includes `clock`
 * itself, so re-rendering with a NEW clock instance forces React to tear
 * down the old interval and re-run the effect's body — exactly as if it were
 * re-subscribing mid-session, without going through a second real
 * start/stop. The recording effect computes `startedAt = clock.now() -
 * elapsedMs` (an offset against whatever `elapsedMs` already holds), so it
 * resumes counting from that value on the new clock. The annotation/import
 * effects instead call their setter unconditionally to `0` at the top of the
 * effect body, so the same re-subscription visibly resets to zero. This is a
 * property of the effects' own code, not something reachable through
 * `App`'s public start/stop handlers today (both always reset `elapsedMs` to
 * `0` themselves before setting `deviceState('recording')`) — it is tested
 * here as the seam's own contract, per the U1 acceptance criterion ("a
 * dedicated test covers clock behaviour — resume vs. reset per clock").
 *
 * The mock setup below is a trimmed copy of `App.test.tsx`'s (same fake
 * classes, same shape) — this file needs its own harness because it drives
 * its own `Clock`, not the shared `silentClock`.
 */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import App, { type AppProps } from "./App";
import { Engine } from "./engine/engine";
import type { Clock } from "./runtime/clock";
import type { DiarizationRunResult } from "./session/diarizationRun";
import { runDiarization } from "./session/diarizationRun";

vi.mock("./engine/engine", () => {
  class Engine {
    static instances: Engine[] = [];
    #listeners = new Set<() => void>();
    #segmentListeners = new Set<
      (m: { type: "final"; text: string; startMs: number; endMs: number }) => void
    >();
    snapshot: { status: string; progress: number; error: string | null } = {
      status: "absent",
      progress: 0,
      error: null,
    };
    load = vi.fn(() => this.setStatus("downloading", { progress: 0, error: null }));
    subscribe = (l: () => void) => {
      this.#listeners.add(l);
      return () => {
        this.#listeners.delete(l);
      };
    };
    getSnapshot = () => this.snapshot;
    onSegment = vi.fn(
      (cb: (m: { type: "final"; text: string; startMs: number; endMs: number }) => void) => {
        this.#segmentListeners.add(cb);
        return () => {
          this.#segmentListeners.delete(cb);
        };
      },
    );
    startLive = vi.fn();
    feedAudio = vi.fn();
    stopLive = vi.fn(async () => {});
    transcribeFile = vi.fn(async () => []);
    diarizer = vi.fn(() => ({
      initialize: vi.fn(async () => {}),
      beginRangedDiarization: vi.fn(async () => {}),
      segmentAndEmbedRange: vi.fn(async () => {}),
      finishDiarization: vi.fn(async () => []),
    }));
    dispose = vi.fn();

    constructor() {
      Engine.instances.push(this);
    }

    setStatus(status: string, patch: { progress?: number; error?: string | null } = {}) {
      this.snapshot = {
        status,
        progress: patch.progress ?? this.snapshot.progress,
        error: patch.error ?? null,
      };
      this.#listeners.forEach((l) => {
        l();
      });
    }

    emitSegment(message: { text: string; startMs: number; endMs: number }) {
      this.#segmentListeners.forEach((cb) => {
        cb({ type: "final", ...message });
      });
    }
  }
  return { Engine };
});

vi.mock("./audio/liveCapture", () => {
  class LiveCapture {
    static instances: LiveCapture[] = [];
    start = vi.fn(async () => {});
    stop = vi.fn();
    getLevel = vi.fn(() => 0);
    recordStream: unknown = { id: "record-stream" };
    constructor() {
      LiveCapture.instances.push(this);
    }
  }
  return { LiveCapture };
});

vi.mock("./session/recordingCoordinator", () => {
  class RecordingCoordinator {
    static instances: RecordingCoordinator[] = [];
    outputName: string | null = "Testordner";
    sink: unknown = null;
    deps: {
      onPersistenceFailure?: (failure: { what: "audio" | "transcript"; error: unknown }) => void;
    };
    start = vi.fn(async (startRecorder: (onChunk: (blob: Blob) => void) => unknown) => {
      startRecorder(() => {});
    });
    stop = vi.fn(async () => {});
    handleFinal = vi.fn(async () => {});
    readRecordedAudio = vi.fn(
      async (): Promise<Blob | null> => new Blob(["audio"], { type: "audio/webm" }),
    );
    constructor(deps: {
      onPersistenceFailure?: (failure: { what: "audio" | "transcript"; error: unknown }) => void;
    }) {
      this.deps = deps;
      RecordingCoordinator.instances.push(this);
    }
  }
  return { RecordingCoordinator };
});

vi.mock("./storage/sessionStore", () => {
  class SessionStore {
    static instances: SessionStore[] = [];
    closeSession = vi.fn(async () => {});
    deleteAllSessions = vi.fn(async () => {});
    constructor() {
      SessionStore.instances.push(this);
    }
  }
  return { SessionStore };
});

vi.mock("./storage/recovery", () => ({
  findCrashCandidates: vi.fn(async () => []),
  recoverSession: vi.fn(async () => null),
}));

vi.mock("./runtime/wakeLock", () => {
  class WakeLockController {
    start = vi.fn(async () => {});
    stop = vi.fn(async () => {});
    handleVisibilityChange = vi.fn(async () => {});
  }
  return { WakeLockController, getBrowserWakeLockProvider: vi.fn(() => null) };
});

function fakeAppendableFile() {
  return { append: vi.fn(async () => {}), close: vi.fn(async () => {}) };
}

vi.mock("./output/fileSink", () => ({
  createFileSink: vi.fn(async () => ({
    kind: "live-mirror",
    name: "Testordner",
    openFile: vi.fn(async () => fakeAppendableFile()),
  })),
  deleteFallbackArtifacts: vi.fn(async () => {}),
}));

vi.mock("./audio/recorder", () => ({
  startOpusRecorder: vi.fn((_stream: unknown, options: { onChunk: (b: Blob) => void }) => {
    options.onChunk(new Blob(["chunk"], { type: "audio/webm" }));
    return { stop: vi.fn() };
  }),
}));

vi.mock("./session/postHocRun", () => ({
  postHocRun: vi.fn(async () => {}),
}));

vi.mock("./session/diarizationRun", () => ({
  runDiarization: vi.fn(async () => ({ aligned: [], timeline: [], diarized: true })),
  resolveFinishOptions: vi.fn(() => ({ clustering: { mode: "auto", distanceThreshold: 0.5 } })),
  diarizationResult: vi.fn((segments: unknown[], timeline: unknown) => ({
    aligned: segments,
    timeline,
    diarized: true,
  })),
  diarizationFallback: vi.fn((segments: unknown[], error?: unknown) => ({
    aligned: segments,
    timeline: [],
    diarized: false,
    error,
  })),
}));

vi.mock("./input/audioFileSource", () => ({
  pickAudioFile: vi.fn(async () => ({ name: "sitzung.m4a", blob: new Blob(["audio"]) })),
}));

vi.mock("./output/writeSpeakerTranscripts", () => ({
  writeSpeakerTranscripts: vi.fn(async () => {}),
}));

interface FakeEngineInstance {
  load: ReturnType<typeof vi.fn>;
  setStatus: (status: string, patch?: { progress?: number; error?: string | null }) => void;
  emitSegment: (message: { text: string; startMs: number; endMs: number }) => void;
}

function latestEngine(): FakeEngineInstance {
  const instances = (Engine as unknown as { instances: FakeEngineInstance[] }).instances;
  return instances[instances.length - 1];
}

const runDiarizationMock = vi.mocked(runDiarization);

function fakeStream(id = "stream"): MediaStream {
  return { id, getTracks: () => [] } as unknown as MediaStream;
}

/** jsdom has no `matchMedia`; stubbed so `DemoLoop`'s typewriter never starts
 * (same reasoning as `App.test.tsx`'s `stubMatchMedia` — nothing here reads
 * it, and an uncontrolled real timer would only add noise). */
function stubMatchMedia(matches: boolean) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => true,
    }),
  });
}

/** Same rationale as `App.test.tsx`'s `stubRequestAnimationFrame`: `VuMeter`'s
 * rAF loop is a real, uncontrolled timer that starts the instant `recording`
 * becomes true and is unrelated to what this file tests. */
function stubRequestAnimationFrame() {
  Object.defineProperty(window, "requestAnimationFrame", {
    configurable: true,
    writable: true,
    value: () => 0,
  });
  Object.defineProperty(window, "cancelAnimationFrame", {
    configurable: true,
    writable: true,
    value: () => {},
  });
}

let getUserMediaMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
  stubMatchMedia(true);
  stubRequestAnimationFrame();
  getUserMediaMock = vi.fn(async () => fakeStream("mic"));
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: getUserMediaMock },
  });
});

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});

function deviceState(): string | null {
  return screen.getByRole("main").getAttribute("data-state");
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

/**
 * A fully controllable `Clock`: `now()` only changes when the test calls
 * `advanceBy`, and `setInterval` never schedules a real timer — it just
 * remembers the handler so the test can invoke it deliberately via
 * `advanceBy`. One clock instance supports exactly one live interval at a
 * time, which is all any single effect ever registers.
 */
interface FakeClock extends Clock {
  advanceBy(ms: number): void;
}

function createFakeClock(): FakeClock {
  let time = 0;
  let handler: (() => void) | null = null;
  return {
    now: () => time,
    setInterval: (fn) => {
      handler = fn;
      return 1;
    },
    clearInterval: () => {
      handler = null;
    },
    advanceBy(ms: number) {
      time += ms;
      handler?.();
    },
  };
}

function renderApp(props: Partial<AppProps> = {}) {
  return render(<App {...props} />);
}

/** Mirrors `App.test.tsx`'s `reachReady()`: loads the model and walks the
 * folder-first setup step, ending with the record button enabled. */
async function reachReady(clock: Clock) {
  const view = renderApp({ clock });
  await flush();

  fireEvent.click(screen.getByRole("button", { name: "Modell laden" }));
  const engine = latestEngine();
  act(() => engine.setStatus("ready", { progress: 1 }));
  fireEvent.click(await waitFor(() => screen.getByRole("button", { name: "Speicherort wählen" })));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Aufnahme starten" })).not.toBeDisabled(),
  );
  await flush();
  getUserMediaMock.mockClear();
  return view;
}

describe("recording clock (U1)", () => {
  it("counts up from the injected clock while recording", async () => {
    const clock = createFakeClock();
    await reachReady(clock);

    fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
    await waitFor(() => expect(deviceState()).toBe("recording"));
    // The clock effect registers `clock.setInterval` from a passive effect,
    // which can still be pending the instant `waitFor` observes the DOM
    // update — flush it before driving the clock, or `advanceBy` can race an
    // interval handler that hasn't been registered yet.
    await flush();

    expect(document.querySelector(".device__timer")?.textContent).toBe("00:00:00");
    act(() => clock.advanceBy(65_000));
    expect(document.querySelector(".device__timer")?.textContent).toBe("00:01:05");
  });
});

describe("recording clock (U1)", () => {
  it("holds its last value once stopped, instead of resetting or continuing", async () => {
    const clock = createFakeClock();
    await reachReady(clock);

    fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
    await waitFor(() => expect(deviceState()).toBe("recording"));
    await flush(); // see the comment on the first test in this file
    act(() => clock.advanceBy(5_000));
    expect(document.querySelector(".device__timer")?.textContent).toBe("00:00:05");

    fireEvent.click(screen.getByRole("button", { name: "Aufnahme stoppen" }));
    await waitFor(() => expect(deviceState()).toBe("stopped"));
    await flush();
    expect(document.querySelector(".device__timer")?.textContent).toBe("00:00:05");

    // Time moving on (e.g. the user leaving the tab open) must not move a
    // display that no interval is driving any more.
    act(() => clock.advanceBy(10_000));
    expect(document.querySelector(".device__timer")?.textContent).toBe("00:00:05");
  });
});

describe("recording clock (U1)", () => {
  it("resumes from its current value if the effect re-subscribes mid-recording, rather than restarting at zero", async () => {
    const clockA = createFakeClock();
    const { rerender } = await reachReady(clockA);

    fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
    await waitFor(() => expect(deviceState()).toBe("recording"));
    await flush(); // see the comment on the first test in this file
    act(() => clockA.advanceBy(7_000));
    expect(document.querySelector(".device__timer")?.textContent).toBe("00:00:07");

    // A new `clock` identity is in the effect's own dependency array, so this
    // forces exactly the same tear-down + re-run a mid-session
    // re-subscription would cause — without a second `startRecording()`.
    const clockB = createFakeClock();
    rerender(<App clock={clockB} />);

    // No tick has fired on clockB yet: `startedAt = clockB.now() - elapsedMs`
    // means the display must still read the resumed value, not zero.
    expect(document.querySelector(".device__timer")?.textContent).toBe("00:00:07");

    act(() => clockB.advanceBy(3_000));
    expect(document.querySelector(".device__timer")?.textContent).toBe("00:00:10");
  });
});

describe("import clock (U1)", () => {
  it("resets to zero if the effect re-subscribes mid-import — unlike the recording clock", async () => {
    const clockA = createFakeClock();
    const { rerender } = await reachReady(clockA);

    // Hold the import pass open so `deviceState` stays 'importing' long
    // enough to observe the clock.
    const postHocRun = (await import("./session/postHocRun")).postHocRun;
    vi.mocked(postHocRun).mockImplementationOnce(() => new Promise(() => {}));

    fireEvent.click(screen.getByRole("radio", { name: "Datei laden" }));
    fireEvent.click(screen.getByRole("button", { name: "Datei wählen" }));
    await waitFor(() => expect(deviceState()).toBe("importing"));
    await flush(); // see the comment on the first test in this file

    act(() => clockA.advanceBy(4_000));
    expect(screen.getByText(/läuft seit/).textContent).toContain("0:04");

    const clockB = createFakeClock();
    rerender(<App clock={clockB} />);

    // The import effect calls its setter unconditionally at the top of its
    // body — re-subscribing must show 0, not the resumed 0:04.
    expect(screen.getByText(/läuft seit/).textContent).toContain("0:00");
  });
});

describe("annotation clock (U1)", () => {
  it("resets to zero if the effect re-subscribes mid-annotation — same reset semantics as the import clock", async () => {
    const clockA = createFakeClock();
    const { rerender } = await reachReady(clockA);

    fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
    await waitFor(() => expect(deviceState()).toBe("recording"));
    act(() => latestEngine().emitSegment({ text: "Hallo Welt", startMs: 0, endMs: 900 }));
    fireEvent.click(screen.getByRole("button", { name: "Aufnahme stoppen" }));
    await waitFor(() => expect(deviceState()).toBe("stopped"));

    // Hold the diarization pass open mid-flight (same deferred-promise idiom
    // `App.test.tsx` uses for its race tests).
    let resolveDiarization!: (result: DiarizationRunResult) => void;
    runDiarizationMock.mockImplementationOnce(
      () =>
        new Promise<DiarizationRunResult>((resolve) => {
          resolveDiarization = resolve;
        }),
    );
    const annotateButton = await waitFor(() =>
      screen.getByRole("button", { name: "Sprecher erkennen" }),
    );
    fireEvent.click(annotateButton);
    await waitFor(() => expect(runDiarizationMock).toHaveBeenCalledTimes(1));
    await flush(); // see the comment on the first test in this file

    act(() => clockA.advanceBy(6_000));
    expect(screen.getByText(/läuft seit/).textContent).toContain("0:06");

    const clockB = createFakeClock();
    rerender(<App clock={clockB} />);

    expect(screen.getByText(/läuft seit/).textContent).toContain("0:00");

    // Let the held pass settle so it doesn't leak into the next test.
    await act(async () => {
      resolveDiarization({ aligned: [], timeline: [], diarized: true });
      await Promise.resolve();
    });
  });
});
