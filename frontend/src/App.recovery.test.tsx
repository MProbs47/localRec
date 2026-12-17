// @vitest-environment jsdom
/**
 * Plan 009b, U6: the missing measurement for ticket 8's acceptance criterion
 * ("Recovery: an offer that arrives during a running session is discarded;
 * a test measures that, rather than deriving it. The latch fires exactly
 * once."). `App.test.tsx`'s "recovery resolution" describe block only
 * ever resolves `findCrashCandidates` BEFORE anything else happens — it never
 * exercises the two guards `App.tsx` documents right next to each other:
 *
 *  - the **arrival guard** (the mount scan's `.then()`): if
 *    `controller.getSnapshot().phase !== 'idle'` when the lookup resolves,
 *    the candidate is dropped, not queued;
 *  - the **one-shot latch** (`recoveryConsumedRef`): set the instant a first
 *    `start()`/`importAudio()` is DISPATCHED, regardless of outcome, and
 *    never unset — checked before the arrival guard even runs.
 *
 * Mirrors `App.problems.test.tsx`'s mock/harness style (same collaborators
 * faked the same way), trimmed to what these scenarios need: no import path,
 * no diarization, no persistence-failure surfaces. The one addition beyond
 * that harness is a hand-controlled deferred promise for
 * `findCrashCandidates`, so the lookup can be made to resolve at a chosen
 * moment instead of during mount.
 */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import App, { type AppProps } from "./App";
import { Engine } from "./engine/engine";
import type { Clock } from "./runtime/clock";
import { findCrashCandidates } from "./storage/recovery";
import type { SessionRecord } from "./storage/sessionStore";

// ---------------------------------------------------------------------------
// Mocks — same shape as App.problems.test.tsx's, trimmed to what these
// scenarios need (no import path, no diarization).
// ---------------------------------------------------------------------------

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

vi.mock("./audio/systemAudio", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./audio/systemAudio")>();
  return {
    ...actual,
    canCaptureSystemAudio: vi.fn(() => true),
  };
});

// ---------------------------------------------------------------------------
// Typed accessors + harness (mirrors App.problems.test.tsx).
// ---------------------------------------------------------------------------

interface FakeEngineInstance {
  load: ReturnType<typeof vi.fn>;
  setStatus: (status: string, patch?: { progress?: number; error?: string | null }) => void;
}

function latestEngine(): FakeEngineInstance {
  const instances = (Engine as unknown as { instances: FakeEngineInstance[] }).instances;
  return instances[instances.length - 1];
}

const findCrashCandidatesMock = vi.mocked(findCrashCandidates);

function fakeStream(id = "stream"): MediaStream {
  return { id, getTracks: () => [] } as unknown as MediaStream;
}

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

const silentClock: Clock = {
  now: () => 0,
  setInterval: () => 0,
  clearInterval: () => {},
};

function renderApp(props: Partial<AppProps> = {}) {
  return render(<App clock={silentClock} {...props} />);
}

async function reachReady() {
  renderApp();
  await flush();
  fireEvent.click(screen.getByRole("button", { name: "Modell laden" }));
  act(() => latestEngine().setStatus("ready", { progress: 1 }));
  fireEvent.click(await waitFor(() => screen.getByRole("button", { name: "Speicherort wählen" })));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Aufnahme starten" })).not.toBeDisabled(),
  );
  await flush();
  getUserMediaMock.mockClear();
}

async function startRecording() {
  fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
  await waitFor(() => expect(deviceState()).toBe("recording"));
}

async function stopRecording() {
  fireEvent.click(screen.getByRole("button", { name: "Aufnahme stoppen" }));
  await waitFor(() => expect(deviceState()).toBe("stopped"));
}

/** A hand-controlled promise: the test decides exactly when it settles,
 * instead of `findCrashCandidates` resolving during mount like every other
 * test in this suite lets it. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const candidate: SessionRecord = {
  id: "sess-crash-1",
  status: "active",
  heartbeatAt: 5_000,
  lastSegmentSeq: 0,
  createdAt: 1_000,
};

// ---------------------------------------------------------------------------
// Positive control — without this, the three negative assertions below could
// pass for the trivial reason that the recovery screen never renders at all.
// ---------------------------------------------------------------------------

describe("positive control", () => {
  it("a candidate that resolves while still idle, before any start, DOES show the recovery screen", async () => {
    const lookup = deferred<SessionRecord[]>();
    findCrashCandidatesMock.mockReturnValueOnce(lookup.promise);

    renderApp();
    await flush();
    expect(deviceState()).toBe("idle"); // still idle — model not even loading yet

    await act(async () => {
      lookup.resolve([candidate]);
      await Promise.resolve();
    });

    await waitFor(() => expect(deviceState()).toBe("recovery"));
  });
});

// ---------------------------------------------------------------------------
// Case 1 — the arrival guard: an offer arriving mid-recording is discarded,
// not deferred to when the recording ends.
// ---------------------------------------------------------------------------

describe("arrival guard", () => {
  it("an offer that resolves during a running recording is discarded, not shown once the recording stops", async () => {
    const lookup = deferred<SessionRecord[]>();
    findCrashCandidatesMock.mockReturnValueOnce(lookup.promise);

    await reachReady();
    await startRecording();

    // The lookup settles WHILE `phase === 'recording'` — the arrival guard
    // (`controller.getSnapshot().phase !== 'idle'`) must drop this candidate.
    await act(async () => {
      lookup.resolve([candidate]);
      await Promise.resolve();
    });
    expect(deviceState()).toBe("recording"); // not 'recovery' — nothing surfaced

    // The measurement the plan actually asks for: stopping and letting
    // everything settle must NOT show the recovery screen either. If the
    // offer had merely been deferred rather than thrown away, it would
    // appear right here.
    await stopRecording();
    await flush();
    expect(deviceState()).toBe("stopped");
  });
});

// ---------------------------------------------------------------------------
// Case 2 — the one-shot latch fires at DISPATCH, so it also refuses an offer
// after a start that never became a recording ('mic-denied'). The arrival
// guard alone would NOT catch this: by the time the lookup resolves, the
// session is back at `phase: 'idle'`.
// ---------------------------------------------------------------------------

describe("one-shot latch — mic-denied", () => {
  it("a start refused as mic-denied still latches, so a later-resolving offer is refused too", async () => {
    const lookup = deferred<SessionRecord[]>();
    findCrashCandidatesMock.mockReturnValueOnce(lookup.promise);

    await reachReady();
    getUserMediaMock.mockRejectedValueOnce(
      Object.assign(new Error("Permission denied"), { name: "NotAllowedError" }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
    await waitFor(() =>
      expect(screen.getByText("Mikrofon-Zugriff abgelehnt.")).toBeInTheDocument(),
    );
    expect(deviceState()).toBe("ready"); // back at idle-equivalent phase — arrival guard alone would let this through

    await act(async () => {
      lookup.resolve([candidate]);
      await Promise.resolve();
    });

    // The latch, not the arrival guard, is what refuses this: the phase IS
    // 'idle' at this point, so only `recoveryConsumedRef` stands in the way.
    expect(deviceState()).toBe("ready");
    expect(screen.getByText("Mikrofon-Zugriff abgelehnt.")).toBeInTheDocument(); // the screen the user DOES see
  });
});

// ---------------------------------------------------------------------------
// Case 3 — the latch is one-way: it flips false -> true at the first
// dispatch and nothing ever flips it back. "Fires exactly once" means, in
// this test, that a candidate resolved AFTER a full start-to-stop cycle
// following the mic-denied refusal above is still refused — the recovery
// offer never resurfaces for the rest of the mount's lifetime, no matter
// what subsequently happens to the session.
// ---------------------------------------------------------------------------

describe("one-shot latch — one-way", () => {
  it("after a mic-denied refusal, a full start/stop cycle still never lets the offer through", async () => {
    const lookup = deferred<SessionRecord[]>();
    findCrashCandidatesMock.mockReturnValueOnce(lookup.promise);

    await reachReady();
    getUserMediaMock.mockRejectedValueOnce(
      Object.assign(new Error("Permission denied"), { name: "NotAllowedError" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
    await waitFor(() =>
      expect(screen.getByText("Mikrofon-Zugriff abgelehnt.")).toBeInTheDocument(),
    );

    // A real, successful recording after the refusal — the latch must
    // survive this too. `findCrashCandidates` is only ever called once per
    // mount (the mount-scan effect's deps never change), so the SAME
    // deferred lookup is still the only one in flight.
    await startRecording();
    await stopRecording();

    // Only now does the lookup resolve — after both the mic-denied attempt
    // AND a full recording have already happened on this one latch.
    await act(async () => {
      lookup.resolve([candidate]);
      await Promise.resolve();
    });
    await flush();

    expect(deviceState()).toBe("stopped"); // never 'recovery' — the latch never unlatches
  });
});
