// @vitest-environment jsdom
/**
 * U9 (plan 005 `2026-07-24-005-refactor-recording-session-aggregate.md`,
 * `[#13]`) — RTL suite locking in the re-entrancy/lifecycle interleavings the
 * whole-repo review flagged as untested: #7 (annotation across a session
 * boundary), plus recovery resolution and permission-denied. #1
 * (double-start), #4 (stop-then-start race) and #9 (meeting double-tap) used
 * to live here too; owner decision 2026-08-15 removed them — see the
 * "App state machine (U9)" describe block below for why (short version: they
 * relied on the Space-bar control the owner removed that day, and the
 * scenarios they simulated are not reproducible through the UI without it).
 *
 * App `new`s every collaborator internally (no prop DI — `engineRef`,
 * `liveCaptureRef`, `coordinatorRef`, `sessionStoreRef`), so each heavy
 * module is `vi.mock`ed with a controllable fake class/function. Every fake
 * class pushes the instance it creates onto a static `instances` array;
 * `latestEngine()`/`latestLiveCapture()`/`latestCoordinator()` below grab the
 * one the CURRENT render is actually holding (App constructs its
 * collaborators once, on first render, and reuses them for the component's
 * lifetime — a fresh `render(<App />)` per test gets fresh instances).
 *
 * **Race windows used to be opened with a genuine deferred promise** (a
 * `resolve` captured out of a `new Promise` executor) on whichever call sat
 * inside the guarded critical section for that scenario, with the SECOND
 * intent driven through the global Space-bar handler — see the removal note
 * above. That technique doesn't appear below any more, but is left described
 * here since `#7` below still opens its own deferred-promise window on
 * `postHocRun`, just without a second racing intent.
 *
 * **Important mock-fidelity note (U1: corrected, see `docs/agents/tdd.md`):**
 * `RecordingCoordinator.start`'s fake actually INVOKES the `startRecorder`
 * callback App passes it (mimicking the real coordinator's
 * `this.#recorder = startRecorder(...)`) — this is mock fidelity only. Since
 * plan 011 U1 step 12, `pendingAnnotation`/the meeting's post-hoc blob comes
 * from `readRecordedAudio()` (mocked separately below), not from an
 * accumulated `recordedChunksRef` (removed by that step), so this call no
 * longer by itself decides whether the #7 scenario is testable.
 *
 * Per the U9 brief: no production code is modified here. One scenario
 * (permission-denied) exercises an existing, unguarded `getUserMedia`
 * rejection in `App.tsx`'s `startRecording` (only `coordinator.start()` has a
 * local try/catch) — see that test's own comment for the test-only
 * `unhandledRejection`-listener swap this requires, which touches nothing in
 * `src/`.
 */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { act, StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// `vitest.setup.ts` already imports this at runtime for every test file, but
// `tsconfig.test.json` isn't aware of that side-loaded setup file (it isn't
// part of the `include` list), so the `Assertion` matcher-type augmentation
// (`toBeDisabled`, ...) needs its own explicit import here for `tsc` to see it.
import "@testing-library/jest-dom/vitest";
import App, { type AppProps } from "./App";
import { LiveCapture } from "./audio/liveCapture";
import { Engine } from "./engine/engine";
import { setLocale } from "./i18n/locale";
import { createFileSink, deleteFallbackArtifacts } from "./output/fileSink";
import { TranscriptStore } from "./output/transcriptStore";
import { writeSpeakerTranscripts } from "./output/writeSpeakerTranscripts";
import type { Clock } from "./runtime/clock";
import { getBrowserWakeLockProvider } from "./runtime/wakeLock";
import type { DiarizationRunResult } from "./session/diarizationRun";
import { runDiarization } from "./session/diarizationRun";
import { postHocRun } from "./session/postHocRun";
import { RecordingCoordinator } from "./session/recordingCoordinator";
import { findCrashCandidates, recoverSession } from "./storage/recovery";
import { type SessionRecord, SessionStore } from "./storage/sessionStore";

// ---------------------------------------------------------------------------
// Mocks. App does `new Engine()` / `new LiveCapture()` / `new
// RecordingCoordinator({...})` / `new SessionStore()` internally — each
// module below is replaced wholesale with a controllable fake. `vi.mock`
// factories are hoisted above the imports, so each class is defined ENTIRELY
// inside its factory (no closing over outer consts).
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
    // Mirrors the real Engine's `load()`: flips to `downloading` synchronously
    // — the test then drives `ready` itself (simulating `initialize()` resolving).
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
    // The deps App wired in — the only way a test can reach the
    // `onPersistenceFailure` channel, which App owns but the real coordinator
    // calls.
    deps: {
      onPersistenceFailure?: (failure: { what: "audio" | "transcript"; error: unknown }) => void;
    };
    // Actually calls `startRecorder` — see the file header's mock-fidelity
    // note (U1: corrected). `readRecordedAudio` below is what actually
    // supplies the post-stop audio blob today; this call only mirrors the
    // real coordinator's shape.
    start = vi.fn(async (startRecorder: (onChunk: (blob: Blob) => void) => unknown) => {
      startRecorder(() => {});
    });
    stop = vi.fn(async () => {});
    handleFinal = vi.fn(async () => {});
    // Plan 011 U1 step 12: the post-hoc pass reads the written `.webm` back
    // instead of a second copy of the recording held in memory. A real
    // recording produces a real (small) Blob here.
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
    // S2 (privacy hardening [F2]): the wipe integration test asserts this was
    // called — see that test below.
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
  // null: App never constructs WakeLockController at all when the provider is
  // absent — one fewer collaborator to fake.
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
  // S2 (privacy hardening [F2]): the wipe integration test asserts this was
  // called — see that test below.
  deleteFallbackArtifacts: vi.fn(async () => {}),
}));

// S2: wraps the REAL TranscriptStore (unmocked elsewhere in this suite — many
// scenarios rely on its actual append/reset/snapshot behavior) so the wipe
// integration test can grab the instance App actually holds and assert it was
// reset, without changing anything about how it behaves. Same
// `static instances` pattern as every other fake class above.
vi.mock("./output/transcriptStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./output/transcriptStore")>();
  class TranscriptStore extends actual.TranscriptStore {
    static instances: TranscriptStore[] = [];
    constructor() {
      super();
      TranscriptStore.instances.push(this);
    }
  }
  return { ...actual, TranscriptStore };
});

vi.mock("./audio/systemAudio", async (importOriginal) => {
  // Keep the REAL `SystemAudioError` class — App does `instanceof` checks on
  // it in `startMeeting`'s catch block.
  const actual = await importOriginal<typeof import("./audio/systemAudio")>();
  return {
    ...actual,
    canCaptureSystemAudio: vi.fn(() => true),
    captureSystemAudio: vi.fn(async () => ({ id: "system-stream" }) as unknown as MediaStream),
  };
});

vi.mock("./audio/recorder", () => ({
  startOpusRecorder: vi.fn((_stream: unknown, options: { onChunk: (b: Blob) => void }) => {
    // Emits one chunk synchronously for structural fidelity with a real
    // MediaRecorder (chunks arrive during the session, not only at stop).
    // Goes nowhere in this suite (U1: corrected) — the coordinator mock
    // above passes its own no-op `onChunk`, and there is no
    // `recordedChunksRef` left to fill; the post-stop audio blob these
    // scenarios need comes from `readRecordedAudio` instead.
    options.onChunk(new Blob(["chunk"], { type: "audio/webm" }));
    return { stop: vi.fn() };
  }),
}));

vi.mock("./session/postHocRun", () => ({
  postHocRun: vi.fn(async () => {}),
}));

vi.mock("./session/diarizationRun", () => ({
  runDiarization: vi.fn(async () => ({ aligned: [], timeline: [], diarized: true })),
  // Pure helpers App calls directly for the import path, whose speaker pass
  // rides along on the transcription's range pass (plan 011, R2).
  resolveFinishOptions: vi.fn(() => ({ clustering: { mode: "auto", distanceThreshold: 0.5 } })),
  diarizationResult: vi.fn((segments: unknown[], timeline: unknown) => ({
    aligned: segments,
    timeline,
    diarized: true,
  })),
  // The `error` argument is carried through deliberately: SD-3's whole point is
  // that a skipped speaker step says WHY, and a fake that swallowed the reason
  // would let that regress unnoticed.
  diarizationFallback: vi.fn((segments: unknown[], error?: unknown) => ({
    aligned: segments,
    timeline: [],
    diarized: false,
    error,
  })),
}));

// Import mode's file dialog — `showOpenFilePicker` doesn't exist under jsdom
// and the `<input type=file>` fallback can't be driven meaningfully, so the
// picker itself is faked and the ORDER of the two steps is what gets tested.
vi.mock("./input/audioFileSource", () => ({
  pickAudioFile: vi.fn(async () => ({ name: "sitzung.m4a", blob: new Blob(["audio"]) })),
}));

vi.mock("./output/writeSpeakerTranscripts", () => ({
  writeSpeakerTranscripts: vi.fn(async () => {}),
}));

// ---------------------------------------------------------------------------
// Typed accessors for the mocked collaborators.
// ---------------------------------------------------------------------------

interface FakeEngineInstance {
  load: ReturnType<typeof vi.fn>;
  onSegment: ReturnType<typeof vi.fn>;
  startLive: ReturnType<typeof vi.fn>;
  feedAudio: ReturnType<typeof vi.fn>;
  stopLive: ReturnType<typeof vi.fn>;
  transcribeFile: ReturnType<typeof vi.fn>;
  diarizer: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
  setStatus: (status: string, patch?: { progress?: number; error?: string | null }) => void;
  emitSegment: (message: { text: string; startMs: number; endMs: number }) => void;
}

interface FakeLiveCaptureInstance {
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  getLevel: ReturnType<typeof vi.fn>;
}

interface FakeCoordinatorInstance {
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  handleFinal: ReturnType<typeof vi.fn>;
  readRecordedAudio: ReturnType<typeof vi.fn>;
  outputName: string | null;
  sink: unknown;
  deps: {
    onPersistenceFailure?: (failure: { what: "audio" | "transcript"; error: unknown }) => void;
  };
}

function latestEngine(): FakeEngineInstance {
  const instances = (Engine as unknown as { instances: FakeEngineInstance[] }).instances;
  return instances[instances.length - 1];
}
function latestLiveCapture(): FakeLiveCaptureInstance {
  const instances = (LiveCapture as unknown as { instances: FakeLiveCaptureInstance[] }).instances;
  return instances[instances.length - 1];
}
function latestCoordinator(): FakeCoordinatorInstance {
  const instances = (RecordingCoordinator as unknown as { instances: FakeCoordinatorInstance[] })
    .instances;
  return instances[instances.length - 1];
}

interface FakeSessionStoreInstance {
  deleteAllSessions: ReturnType<typeof vi.fn>;
}

function latestSessionStore(): FakeSessionStoreInstance {
  const instances = (SessionStore as unknown as { instances: FakeSessionStoreInstance[] })
    .instances;
  return instances[instances.length - 1];
}
function latestTranscriptStore(): TranscriptStore {
  const instances = (TranscriptStore as unknown as { instances: TranscriptStore[] }).instances;
  return instances[instances.length - 1];
}

const findCrashCandidatesMock = vi.mocked(findCrashCandidates);
const recoverSessionMock = vi.mocked(recoverSession);
const postHocRunMock = vi.mocked(postHocRun);
const runDiarizationMock = vi.mocked(runDiarization);
const writeSpeakerTranscriptsMock = vi.mocked(writeSpeakerTranscripts);
const deleteFallbackArtifactsMock = vi.mocked(deleteFallbackArtifacts);
const createFileSinkMock = vi.mocked(createFileSink);

// ---------------------------------------------------------------------------
// Test harness helpers.
// ---------------------------------------------------------------------------

function fakeStream(id = "stream"): MediaStream {
  // `getTracks` is real here because `prepareRecording` releases the
  // permission-only stream again (App.tsx, hardware test 01 finding 1).
  return { id, getTracks: () => [] } as unknown as MediaStream;
}

/** jsdom has no `matchMedia` at all; stubbed "reduced motion on" so `DemoLoop`'s
 * typewriter `setInterval` never starts (it would otherwise tick real timers
 * during `waitFor`s and update state outside any `act()` this suite drives). */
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

// U2 (race-flake hardening):
// jsdom's `requestAnimationFrame` is a REAL, uncontrolled timer (fires ~16 ms
// later on the wall clock, confirmed by measurement — nothing this suite
// drives waits for it or mocks it away). `VuMeter` (mounted whenever
// `deviceState === 'recording'`) starts an rAF loop the instant recording
// begins; its very first tick always calls `setFill` (its `lastFill` sentinel
// starts at `-1`, so ANY level — including the constant `0` every fake
// `LiveCapture.getLevel` in this file returns — differs from it), causing a
// real re-render OUTSIDE of any `act()`/`fireEvent()` this suite wraps. Same
// fix shape as `stubMatchMedia` above, same reason: no assertion here reads
// the VU meter's fill, so neutering the callback (never invoking it) removes
// this one source of real-timer-driven renders without changing anything
// under test.
//
// IMPORTANT — the stub above was a PARTIAL mitigation, not a full fix: a
// newly found, pre-existing (independent of every change in that unit —
// reproduced on unmodified `App.tsx`/`App.test.tsx` too) flake in test #4
// survived it. Confirmed via direct A/B measurement: ~1 in 25-40 isolated
// `App.test.tsx`-only runs still failed the same way (`getUserMediaMock`/
// `coordinator.start` called twice, same "not configured to support
// act(...)" console warning) both before and after this stub. The root
// cause was the SAME class of bug: the recording elapsed-clock's real
// `window.setInterval` (App.tsx, 250 ms, ran for as long as `recording` was
// true) could tick — and call `setElapsedMs` outside any `act()` — during
// the exact synchronous tap-then-tap window #4 relies on. Unlike
// `requestAnimationFrame`, this couldn't be stubbed the same way: RTL's own
// `waitFor` (`@testing-library/dom/dist/wait-for.js`) uses
// `window.setInterval` for ITS OWN 50 ms polling loop when real timers are
// active, so blanket-stubbing `setInterval` would break `waitFor` itself
// suite-wide.
//
// **Fixed (U1, `src/runtime/clock.ts`):** all three of App's view clocks
// (recording/annotation/import duration) now read time and schedule their
// ticks through an injected `Clock` instead of `performance.now()`/
// `window.setInterval` directly. `renderApp()` above renders with a
// `silentClock` whose `now()` is constant and whose `setInterval` never
// schedules a real callback, so none of the three clocks can tick — and
// therefore can't render — outside this suite's own `act()`/`fireEvent()`
// calls, without touching `window.setInterval` globally (`waitFor` keeps
// working). 150 isolated `App.test.tsx`-only runs after this fix: 150/150
// green, zero "not configured to support act(...)" warnings (see the
// acceptance report for this unit).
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

/** `<main className="device" data-state={deviceState}>` — the one reliable,
 * virtualization-independent hook for asserting App's current screen state
 * (`LiveTranscript`/`SpeakerView` are virtualized and don't reliably render
 * row text under jsdom's zero-height layout — see `StoppedScreen.test.tsx`). */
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

// U1 (flake hardening, `src/runtime/clock.ts`): a clock that never ticks on
// its own — `now()` is constant and `setInterval` never schedules a real
// timer callback — so none of App's three view clocks (recording/annotation/
// import duration) produce a render outside this suite's own `act()`/
// `fireEvent()` calls. No assertion in this file reads a timer display
// (`formatTimer`/`.device__timer` do not appear here), so this changes
// nothing under test — see the (now-fixed) flake comment below.
const silentClock: Clock = {
  now: () => 0,
  setInterval: () => 0,
  clearInterval: () => {},
};

/** Renders `<App />` with the silent clock above, applied at every call site
 * in this file (U1). */
function renderApp(props: Partial<AppProps> = {}) {
  return render(<App clock={silentClock} {...props} />);
}

/** Renders App, loads the model, and drives Engine's fake FSM
 * idle -> downloading -> ready (mirroring the real `load()` -> `initialize()`
 * flow), then walks the folder-first setup step (hardware test 01, findings 1 +
 * 2: no folder is ever restored silently any more, so every session picks its
 * storage location — and the mic permission — via `RecordSetupView` before the
 * record button unlocks). Ends with the record button enabled. */
async function reachReady() {
  renderApp();
  await flush();

  fireEvent.click(screen.getByRole("button", { name: "Modell laden" }));
  const engine = latestEngine();
  expect(engine.load).toHaveBeenCalledTimes(1);

  act(() => engine.setStatus("ready", { progress: 1 }));
  fireEvent.click(await waitFor(() => screen.getByRole("button", { name: "Speicherort wählen" })));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Aufnahme starten" })).not.toBeDisabled(),
  );
  await flush(); // let the setup's mic-permission request settle before the test drives on
  // The setup step asks for the mic ONCE, purely for the permission (App.tsx's
  // `prepareRecording` releases that stream again). Every test below counts
  // `getUserMedia` calls made by RECORDING, so start them from zero.
  getUserMediaMock.mockClear();
}

/** `reachReady()` without the folder step — the state an import now starts from. */
async function reachReadyWithoutFolder() {
  renderApp();
  await flush();
  fireEvent.click(screen.getByRole("button", { name: "Modell laden" }));
  act(() => latestEngine().setStatus("ready", { progress: 1 }));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Speicherort wählen" })).toBeInTheDocument(),
  );
  fireEvent.click(screen.getByRole("radio", { name: "Datei laden" }));
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

// Owner decision 2026-07-27: an import asks WHAT first and WHERE second. The
// park/launch pair that makes the reversal possible lives in App (the file
// waits in a ref while the folder picker runs), so the order is locked here
// and not only in `ImportView.test.tsx`.
describe("import: file first, folder second", () => {
  it("parks the picked file until the folder resolves, then runs exactly one import", async () => {
    await reachReadyWithoutFolder();

    fireEvent.click(screen.getByRole("button", { name: "Datei wählen" }));

    // Step 1 done, nothing started: starting here would need a second picker
    // inside the same gesture, which the browser forbids.
    const chooseLocation = await screen.findByRole("button", { name: "Speicherort wählen" });
    expect(postHocRunMock).not.toHaveBeenCalled();
    expect(screen.getByText(/sitzung\.m4a/)).toBeInTheDocument();

    fireEvent.click(chooseLocation);

    await waitFor(() => expect(postHocRunMock).toHaveBeenCalledTimes(1));
  });

  it("starts immediately on the file click when a folder is already set (second import)", async () => {
    await reachReady(); // this one DOES choose a folder
    fireEvent.click(screen.getByRole("radio", { name: "Datei laden" }));

    fireEvent.click(screen.getByRole("button", { name: "Datei wählen" }));

    await waitFor(() => expect(postHocRunMock).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("button", { name: "Speicherort wählen" })).toBeNull();
  });
});

describe("import: file first, folder second", () => {
  // Review finding #2. The import path's speaker consumer used to call
  // `beginRangedDiarization()` and nothing else, which left the models to the
  // opportunistic prefetch — explicitly fire-and-forget, and the one thing that
  // cannot be relied on in exactly the airplane-mode case the product promise
  // is about. The meeting path never had the problem because `runDiarization`
  // initializes for it. Asserted through the deps `postHocRun` was handed,
  // because that is where the ordering actually lives.
  it("loads the speaker models inside `begin`, before the first range can arrive", async () => {
    await reachReady();
    fireEvent.click(screen.getByRole("radio", { name: "Datei laden" }));

    const order: string[] = [];
    latestEngine().diarizer.mockReturnValue({
      initialize: vi.fn(async () => {
        order.push("initialize");
      }),
      beginRangedDiarization: vi.fn(async () => {
        order.push("beginRangedDiarization");
      }),
      segmentAndEmbedRange: vi.fn(async () => {}),
      finishDiarization: vi.fn(async () => []),
    });

    fireEvent.click(screen.getByRole("button", { name: "Datei wählen" }));
    await waitFor(() => expect(postHocRunMock).toHaveBeenCalledTimes(1));

    await postHocRunMock.mock.calls[0][1].diarization!.begin();

    expect(order).toEqual(["initialize", "beginRangedDiarization"]);
  });
});

describe("import: file first, folder second", () => {
  // SD-3, restored for the import path. A dead embedder used to reject the
  // whole pass, and this `.catch` then showed the import-failed screen — for a
  // transcript that was already written to disk and drawn on screen. The pass
  // now carries its speaker failure back instead of throwing it.
  it("keeps a finished transcript when only the speaker half failed, and says why", async () => {
    await reachReady();
    fireEvent.click(screen.getByRole("radio", { name: "Datei laden" }));

    postHocRunMock.mockResolvedValueOnce({
      rangeCount: 3,
      timeline: null,
      emptyRanges: 0,
      failedRanges: 0,
      diarizationError: new Error("embedder session died"),
    });

    fireEvent.click(screen.getByRole("button", { name: "Datei wählen" }));

    // Not the error screen: the import itself succeeded.
    await waitFor(() => expect(deviceState()).toBe("stopped"));
    expect(await screen.findByText(/Sprecher-Erkennung nicht möglich/)).toHaveTextContent(
      "embedder session died",
    );
    // No speaker export for a run that has no speakers.
    expect(writeSpeakerTranscriptsMock).not.toHaveBeenCalled();
  });
});

/** Holds the next diarization pass open; the returned function settles it. */
function holdNextDiarizationPass(): (result: DiarizationRunResult) => void {
  let resolveDiarization!: (result: DiarizationRunResult) => void;
  runDiarizationMock.mockImplementationOnce(
    () =>
      new Promise<DiarizationRunResult>((resolve) => {
        resolveDiarization = resolve;
      }),
  );
  return (result) => resolveDiarization(result);
}

function holdNextExportWrite(): () => void {
  let releaseWrite!: () => void;
  writeSpeakerTranscriptsMock.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        releaseWrite = () => resolve();
      }),
  );
  return () => releaseWrite();
}

async function resolveInsideAct(
  resolve: (result: DiarizationRunResult) => void,
  result: DiarizationRunResult,
) {
  await act(async () => {
    resolve(result);
    await Promise.resolve();
    await Promise.resolve();
  });
}

let reloadMock: ReturnType<typeof vi.fn>;
const realLocation = window.location;

function stubReloadingLocation() {
  reloadMock = vi.fn();
  Object.defineProperty(window, "location", {
    configurable: true,
    value: { ...realLocation, reload: reloadMock },
  });
}

function restoreLocationAndCaches() {
  Object.defineProperty(window, "location", { configurable: true, value: realLocation });
  Reflect.deleteProperty(globalThis, "caches");
}

describe("App state machine (U9)", () => {
  describe("baseline: record mode start -> stop", () => {
    it("exercises the full collaborator call sequence with no races involved", async () => {
      await reachReady();
      const engine = latestEngine();

      fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
      await waitFor(() => expect(deviceState()).toBe("recording"));

      const liveCapture = latestLiveCapture();
      const coordinator = latestCoordinator();
      expect(getUserMediaMock).toHaveBeenCalledTimes(1);
      expect(liveCapture.start).toHaveBeenCalledTimes(1);
      expect(coordinator.start).toHaveBeenCalledTimes(1);
      expect(engine.startLive).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByRole("button", { name: "Aufnahme stoppen" }));
      await waitFor(() => expect(deviceState()).toBe("stopped"));

      expect(liveCapture.stop).toHaveBeenCalledTimes(1);
      expect(engine.stopLive).toHaveBeenCalledTimes(1);
      expect(coordinator.stop).toHaveBeenCalledTimes(1);
    });
  });

  // #1 (double-start), #4 (stop-then-start race) and #9 (meeting double-tap)
  // used to live here as three RTL tests that each fired a genuine SECOND
  // intent into the guarded window a deferred promise held open — see the
  // file header's "Race windows..." paragraph for the general shape. All
  // three could only do that through the global Space-bar handler: it never
  // checked the RecordButton's `disabled` attribute, whereas a second
  // `fireEvent.click` on the SAME button cannot land the second intent at
  // all — `runExclusive` (App.tsx, U2/ADR-0001) flips `busy` synchronously
  // before any `await`, and React flushes that state change (and the
  // resulting `disabled` attribute) synchronously before the first
  // `fireEvent.click`/`fireEvent.keyDown` call even returns, confirmed by
  // instrumenting each of these three tests with `fireEvent.click` in place
  // of the Space taps: the button was already `disabled` by the second call,
  // so a click-driven rewrite would prove nothing beyond "a disabled button
  // ignores clicks" — exactly the case the file header already warns
  // against. Owner decision 2026-08-15 removes the Space control (it was
  // also the prime suspect for the load-dependent flake in the old #4 test —
  // see the keydown effect's doc comment in App.tsx), which makes the
  // scenarios these three tests simulated unreachable through the UI: two
  // record/stop/meeting-stop intents can no longer land in the same guarded
  // window without a second input channel that bypasses `disabled`, and none
  // remains. `runExclusive`/`transitionRef` stays in App.tsx regardless, as
  // defense in depth for any future second caller of `toggleRecording`.
});

describe("App state machine (U9)", () => {
  describe("#7 annotation across a session boundary (recordingGenerationRef)", () => {
    it("discards a stale diarization result once a new recording has begun", async () => {
      await reachReady();

      // First recording: emit a transcript segment (so annotation doesn't
      // skip on "nothing transcribed"), then stop — the mic path parks the
      // recorded audio as `pendingAnnotation`.
      fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
      await waitFor(() => expect(deviceState()).toBe("recording"));
      act(() => latestEngine().emitSegment({ text: "Hallo Welt", startMs: 0, endMs: 900 }));
      fireEvent.click(screen.getByRole("button", { name: "Aufnahme stoppen" }));
      await waitFor(() => expect(deviceState()).toBe("stopped"));

      // Hold the diarization pass open mid-flight.
      const resolveDiarization = holdNextDiarizationPass();
      // `deviceState` flips to `stopped` before `pendingAnnotation` is parked
      // (that happens in a later continuation of the same stop), so wait for the
      // BUTTON, not just the screen — a plain `getByRole` here made this test
      // flaky under parallel load.
      const annotateButton = await waitFor(() =>
        screen.getByRole("button", { name: "Sprecher erkennen" }),
      );
      fireEvent.click(annotateButton);
      await waitFor(() => expect(runDiarizationMock).toHaveBeenCalledTimes(1));

      // Begin a NEW recording while the old pass is still in flight — this
      // bumps `recordingGenerationRef` past the value the in-flight pass
      // captured when it started.
      fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
      await waitFor(() => expect(deviceState()).toBe("recording"));

      // The stale pass now resolves successfully...
      await resolveInsideAct(resolveDiarization, {
        aligned: [{ text: "Hallo Welt", startMs: 0, endMs: 900, speaker: 0 }],
        timeline: [],
        diarized: true,
      });

      // ...but must be discarded: it belongs to a recording that no longer
      // exists on screen, so the new session's export files/display must
      // never see it.
      expect(writeSpeakerTranscriptsMock).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole("button", { name: "Aufnahme stoppen" }));
      await waitFor(() => expect(deviceState()).toBe("stopped"));
      expect(document.querySelector(".speaker-view")).toBeNull();
    });
  });
});

describe("App state machine (U9)", () => {
  describe("#7 annotation across a session boundary (recordingGenerationRef)", () => {
    /**
     * The same defect one `await` further in. The guard at the top of
     * `applyAnnotation` proves the session was current when the RESULT arrived;
     * it proves nothing about the moment after `writeSpeakerTranscripts` has
     * been awaited — writing a `.txt` and an `.srt` through a file sink, which
     * on a long transcript is not instantaneous. A recording started inside
     * that window used to inherit the previous run's finished speaker step.
     */
    it("does not report the speaker step finished for a session that ended during the export write", async () => {
      await reachReady();
      // Without a sink the export path is skipped entirely, so the window this
      // test is about would not exist.
      latestCoordinator().sink = { kind: "live-mirror" };

      fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
      await waitFor(() => expect(deviceState()).toBe("recording"));
      act(() => latestEngine().emitSegment({ text: "Hallo Welt", startMs: 0, endMs: 900 }));
      fireEvent.click(screen.getByRole("button", { name: "Aufnahme stoppen" }));
      await waitFor(() => expect(deviceState()).toBe("stopped"));

      const resolveDiarization = holdNextDiarizationPass();
      // Hold the export write open — this is the window under test.
      const releaseWrite = holdNextExportWrite();

      fireEvent.click(
        await waitFor(() => screen.getByRole("button", { name: "Sprecher erkennen" })),
      );
      await waitFor(() => expect(runDiarizationMock).toHaveBeenCalledTimes(1));

      await resolveInsideAct(resolveDiarization, {
        aligned: [{ text: "Hallo Welt", startMs: 0, endMs: 900, speaker: 0 }],
        timeline: [],
        diarized: true,
      });
      // The write really did start for the session that asked for it.
      await waitFor(() => expect(writeSpeakerTranscriptsMock).toHaveBeenCalledTimes(1));

      // A new session begins while that write is still in flight.
      fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
      await waitFor(() => expect(deviceState()).toBe("recording"));
      act(() => latestEngine().emitSegment({ text: "Zweite Sitzung", startMs: 0, endMs: 900 }));

      await act(async () => {
        releaseWrite();
        await Promise.resolve();
        await Promise.resolve();
      });

      fireEvent.click(screen.getByRole("button", { name: "Aufnahme stoppen" }));
      await waitFor(() => expect(deviceState()).toBe("stopped"));

      // "Neu erkennen" is the label for a FINISHED speaker step. The new
      // session has not run one, so it must be offered the first-run label.
      expect(await screen.findByRole("button", { name: "Sprecher erkennen" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Neu erkennen" })).toBeNull();
    });
  });
});

describe("App state machine (U9)", () => {
  /**
   * The status line is one slot and newest-wins, which is right for problems of
   * equal weight and wrong across one boundary: "this recording is no longer
   * being saved" (R22) must not be displaced by something inconsequential. The
   * app's own `unhandledrejection` backstop is the cheapest way for that to
   * happen — any stray rejection anywhere on the page reaches it.
   */
  describe("the persistence warning is sticky", () => {
    it('an ordinary run problem does not overwrite "no longer saving"', async () => {
      await reachReady();

      act(() => {
        latestCoordinator().deps.onPersistenceFailure?.({
          what: "audio",
          error: new Error("disk gone"),
        });
      });
      // The STRING, not the node: React updates the same text node in place, so
      // holding the element would compare the new text against itself and the
      // assertion below would pass no matter what.
      const stickyText = (await screen.findByText(/Audio/, { selector: ".run-status__message" }))
        .textContent;

      // Something unrelated fails in the background.
      act(() => {
        window.dispatchEvent(
          new PromiseRejectionEvent("unhandledrejection", {
            promise: Promise.reject(new Error("irgendwas")).catch(
              () => undefined,
            ) as Promise<never>,
            reason: new Error("irgendwas"),
          }),
        );
      });

      expect(document.querySelector(".run-status__message")?.textContent).toBe(stickyText);
    });
  });
});

describe("App state machine (U9)", () => {
  describe("the persistence warning is sticky", () => {
    it("a second persistence failure DOES replace the first — newer news about the same thing", async () => {
      await reachReady();

      act(() => {
        latestCoordinator().deps.onPersistenceFailure?.({
          what: "audio",
          error: new Error("disk gone"),
        });
      });
      const first = document.querySelector(".run-status__message")?.textContent;

      act(() => {
        latestCoordinator().deps.onPersistenceFailure?.({
          what: "transcript",
          error: new Error("disk gone"),
        });
      });

      expect(document.querySelector(".run-status__message")?.textContent).not.toBe(first);
    });

    it("dismissing still clears it — stickiness is against being overwritten, not against the user", async () => {
      await reachReady();

      act(() => {
        latestCoordinator().deps.onPersistenceFailure?.({
          what: "audio",
          error: new Error("disk gone"),
        });
      });
      fireEvent.click(await screen.findByRole("button", { name: "Meldung schliessen" }));

      expect(document.querySelector(".run-status__message")).toBeNull();
    });
  });
});

describe("App state machine (U9)", () => {
  /**
   * The lock's VISIBLE half, pinned so it stays that way. One ORT session
   * cannot serve two speaker passes; the control disappearing while a pass runs
   * is what makes that legible, and it is the reason the refusal inside
   * `runAnnotation` is unreachable from the screen (see its comment).
   */
  describe("a running speaker pass takes its own button away", () => {
    it("hides the control while the pass runs and offers it again afterwards", async () => {
      await reachReady();

      fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
      await waitFor(() => expect(deviceState()).toBe("recording"));
      act(() => latestEngine().emitSegment({ text: "Hallo Welt", startMs: 0, endMs: 900 }));
      fireEvent.click(screen.getByRole("button", { name: "Aufnahme stoppen" }));
      await waitFor(() => expect(deviceState()).toBe("stopped"));

      // A pass that never finishes: the lock stays held for the rest of the test.
      let resolveDiarization!: (result: DiarizationRunResult) => void;
      runDiarizationMock.mockImplementationOnce(
        () =>
          new Promise<DiarizationRunResult>((resolve) => {
            resolveDiarization = resolve;
          }),
      );

      const annotate = await waitFor(() =>
        screen.getByRole("button", { name: "Sprecher erkennen" }),
      );
      fireEvent.click(annotate);
      await waitFor(() => expect(runDiarizationMock).toHaveBeenCalledTimes(1));

      // The control is gone while the pass runs — the lock is visible, not just
      // enforced. `annotate` is now a detached node, which is precisely the
      // point: there is nothing left to press.
      expect(annotate).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Sprecher erkennen" })).toBeNull();

      // And it comes back once the pass is over, so the lock is a state, not a
      // one-way door.
      await act(async () => {
        resolveDiarization({ aligned: [], timeline: [], diarized: false });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(
        await screen.findByRole("button", { name: "Sprecher-Erkennung erneut versuchen" }),
      ).toBeInTheDocument();
      expect(runDiarizationMock).toHaveBeenCalledTimes(1);
    });
  });
});

describe("App state machine (U9)", () => {
  describe("recovery resolution", () => {
    const candidate: SessionRecord = {
      id: "sess-crash-1",
      status: "active",
      heartbeatAt: 5_000,
      lastSegmentSeq: 0,
      createdAt: 1_000,
    };

    it('"Fortsetzen" ("Resume") recovers the session and lands on stopped once the model is ready', async () => {
      findCrashCandidatesMock.mockResolvedValueOnce([candidate]);
      recoverSessionMock.mockResolvedValueOnce({
        recovered: true,
        session: { ...candidate, status: "closed", heartbeatAt: 6_000 },
        segments: [
          { sessionId: candidate.id, seq: 0, text: "Wiederhergestellt", startMs: 0, endMs: 900 },
        ],
      });

      renderApp();
      await waitFor(() => expect(deviceState()).toBe("recovery"));

      // A model already cached from an earlier session — ready before the
      // user resolves the recovery offer (the offer surfaces regardless of
      // model readiness, "vor allem anderen").
      act(() => latestEngine().setStatus("ready", { progress: 1 }));

      fireEvent.click(screen.getByRole("button", { name: "Fortsetzen" }));

      await waitFor(() => expect(recoverSessionMock).toHaveBeenCalledTimes(1));
      expect(recoverSessionMock).toHaveBeenCalledWith(
        expect.anything(),
        candidate.id,
        expect.any(Number),
      );
      await waitFor(() => expect(deviceState()).toBe("stopped"));
    });

    it('"Verwerfen" ("Discard") discards the crash candidate and lands back at the pre-model landing', async () => {
      findCrashCandidatesMock.mockResolvedValueOnce([candidate]);

      renderApp();
      await waitFor(() => expect(deviceState()).toBe("recovery"));

      fireEvent.click(screen.getByRole("button", { name: "Verwerfen" }));

      await waitFor(() => expect(deviceState()).toBe("idle"));
      expect(recoverSessionMock).not.toHaveBeenCalled();
    });
  });
});

describe("App state machine (U9)", () => {
  describe("permission-denied", () => {
    it("a getUserMedia rejection is caught, shows the mic-denied screen, and leaves nothing half-open", async () => {
      await reachReady();
      const liveCapture = latestLiveCapture();
      const coordinator = latestCoordinator();
      getUserMediaMock.mockRejectedValueOnce(
        Object.assign(new Error("Permission denied"), { name: "NotAllowedError" }),
      );

      // `startRecording` wraps mic acquisition in a try/catch (App.tsx), so a
      // denied mic is handled cleanly — no unhandled rejection escapes
      // `toggleRecording`'s `void startRecording()`. If that catch regressed,
      // this rejection would surface as an unhandled rejection and fail the run.
      fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
      await waitFor(() => expect(getUserMediaMock).toHaveBeenCalledTimes(1));
      await flush();

      // Nothing half-open, still on `ready`, and the denial is now named on
      // screen (not silent).
      expect(liveCapture.start).not.toHaveBeenCalled();
      expect(coordinator.start).not.toHaveBeenCalled();
      expect(deviceState()).toBe("ready");
      expect(screen.getByText("Mikrofon-Zugriff abgelehnt.")).toBeInTheDocument();
    });

    it('the in-place "Erneut versuchen" ("Try again") retry re-requests the mic and records once granted — no reload', async () => {
      await reachReady();
      getUserMediaMock.mockRejectedValueOnce(
        Object.assign(new Error("Permission denied"), { name: "NotAllowedError" }),
      );

      fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
      await waitFor(() =>
        expect(screen.getByText("Mikrofon-Zugriff abgelehnt.")).toBeInTheDocument(),
      );

      // The user has since allowed the mic in the browser: the retry's
      // getUserMedia (the default resolving mock) now succeeds → records, with
      // no page reload, and the mic-denied screen clears.
      fireEvent.click(screen.getByRole("button", { name: "Erneut versuchen" }));
      await waitFor(() => expect(deviceState()).toBe("recording"));

      expect(latestLiveCapture().start).toHaveBeenCalledTimes(1);
      expect(latestCoordinator().start).toHaveBeenCalledTimes(1);
      expect(getUserMediaMock).toHaveBeenCalledTimes(2); // denied once, then granted
      expect(screen.queryByText("Mikrofon-Zugriff abgelehnt.")).toBeNull();
    });
  });
});

describe("App state machine (U9)", () => {
  describe("regression lock: resetAnnotationState (U6)", () => {
    it("runs two consecutive start->stop cycles without throwing (no self-recursion stack overflow)", async () => {
      await reachReady();

      for (let i = 0; i < 2; i += 1) {
        fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
        await waitFor(() => expect(deviceState()).toBe("recording"));
        fireEvent.click(screen.getByRole("button", { name: "Aufnahme stoppen" }));
        await waitFor(() => expect(deviceState()).toBe("stopped"));
        // U2 race-flake hardening: the live-mic
        // branch of `stopRecording` (App.tsx) sets `deviceState('stopped')` as its
        // FIRST synchronous instruction — before `await engine.stopLive()` / `await
        // coordinator.stop()` even start — while the `runExclusive` re-entrancy guard
        // (`transitionRef`/`busy`) only clears in the `finally` AFTER those awaits.
        // Waiting on `deviceState` alone confirms the state flip but NOT that the
        // guard has cleared; under CPU contention the next loop iteration's start
        // click can land in that gap and silently no-op (`transitionRef.current` still
        // true), so `deviceState` never reaches `'recording'` again and the following
        // `waitFor` times out. The start button is gated by the SAME `busy` the
        // guard's `finally` resets, so waiting for it to become clickable again is the
        // one signal that actually confirms the whole handler — guard included — has
        // finished, not just its first side effect.
        await waitFor(() =>
          expect(screen.getByRole("button", { name: "Aufnahme starten" })).not.toBeDisabled(),
        );
      }

      // If `resetAnnotationState` still self-recursed (the pre-U6 bug), one of
      // the `fireEvent.click` calls above would have thrown a stack-overflow
      // `RangeError` synchronously — simply completing both cycles IS the lock.
      expect(deviceState()).toBe("stopped");
    });
  });
});

describe("App state machine (U9)", () => {
  describe("S2 wipe (privacy hardening [F2])", () => {
    // Owner feedback (2026-07-26) replaced S2's red in-screen button + its
    // Ja/Abbrechen row with the "clear with refresh" engraving under the
    // display. The PRIVACY guarantee this test locks is unchanged and is the
    // whole reason the action still exists: a browser reload alone does NOT
    // clear `SessionStore`'s IndexedDB rows or the OPFS fallback artifacts,
    // so the engraving must wipe both BEFORE it reloads — otherwise the
    // label lies and a shared computer keeps the recordings.
    beforeEach(stubReloadingLocation);
    afterEach(restoreLocationAndCaches);

    it('"Löschen & neu laden" ("clear with refresh") wipes SessionStore + the OPFS fallback artifacts, then reloads the page', async () => {
      renderApp();
      await flush();
      fireEvent.click(screen.getByRole("button", { name: "Modell laden" }));
      act(() => latestEngine().setStatus("ready", { progress: 1 }));
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Speicherort wählen" })).toBeInTheDocument(),
      );

      fireEvent.click(screen.getByRole("button", { name: "Löschen & neu laden" }));

      await waitFor(() => expect(reloadMock).toHaveBeenCalledTimes(1));
      expect(latestSessionStore().deleteAllSessions).toHaveBeenCalledTimes(1);
      expect(deleteFallbackArtifactsMock).toHaveBeenCalledTimes(1);
    });
  });
});

describe("App state machine (U9)", () => {
  describe("S2 wipe (privacy hardening [F2])", () => {
    beforeEach(stubReloadingLocation);
    afterEach(restoreLocationAndCaches);

    // Owner feedback (2026-07-27): the same click must also make the reload
    // bring the CURRENT build. Without the app-shell wipe, the precached old
    // bundle survives at least one more reload and only a hard reload
    // (Ctrl+Shift+R — not something a tester knows) breaks the tie. Cache
    // Storage doesn't exist in jsdom, so the real API surface is defined here
    // rather than mocking the module away; `onnx-runtime-wasm` is in the list
    // to prove the expensive download is spared end-to-end, not just in
    // `appShellCache.test.ts`.
    it("also drops the cached app shell — but never the ONNX-Runtime WASM cache", async () => {
      const deleted: string[] = [];
      Object.defineProperty(globalThis, "caches", {
        configurable: true,
        value: {
          keys: async () => [
            "workbox-precache-v2-https://localrec.pages.dev/",
            "onnx-runtime-wasm",
          ],
          delete: async (name: string) => {
            deleted.push(name);
            return true;
          },
        },
      });

      renderApp();
      await flush();
      fireEvent.click(screen.getByRole("button", { name: "Modell laden" }));
      act(() => latestEngine().setStatus("ready", { progress: 1 }));
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Speicherort wählen" })).toBeInTheDocument(),
      );

      fireEvent.click(screen.getByRole("button", { name: "Löschen & neu laden" }));

      await waitFor(() => expect(reloadMock).toHaveBeenCalledTimes(1));
      expect(deleted).toEqual(["workbox-precache-v2-https://localrec.pages.dev/"]);
    });
  });
});

describe("App state machine (U9)", () => {
  describe("S2 wipe (privacy hardening [F2])", () => {
    beforeEach(stubReloadingLocation);
    afterEach(restoreLocationAndCaches);

    it("a failing wipe still reloads — the refresh the label promises is never swallowed by a storage error", async () => {
      renderApp();
      await flush();
      fireEvent.click(screen.getByRole("button", { name: "Modell laden" }));
      act(() => latestEngine().setStatus("ready", { progress: 1 }));
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Speicherort wählen" })).toBeInTheDocument(),
      );

      latestSessionStore().deleteAllSessions.mockRejectedValueOnce(new Error("IndexedDB blocked"));

      fireEvent.click(screen.getByRole("button", { name: "Löschen & neu laden" }));

      await waitFor(() => expect(reloadMock).toHaveBeenCalledTimes(1));
    });

    it("is not offered mid-recording — a reload there would drop the running session", async () => {
      await reachReady();
      expect(screen.getByRole("button", { name: "Löschen & neu laden" })).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
      await waitFor(() => expect(deviceState()).toBe("recording"));
      expect(screen.queryByRole("button", { name: "Löschen & neu laden" })).toBeNull();
    });
  });
});

/**
 * Regression lock for the DEV-only "Modell laden bleibt bei 0 %" ("model loading stuck at 0%") hang:
 * `main.tsx` renders App
 * inside `<StrictMode>`, which in development mounts → unmounts → remounts,
 * running the mount effect's cleanup once. That cleanup used to call
 * `engine.dispose()` → `worker.terminate()`, while `engineRef` (a render-time
 * `useRef` singleton) kept handing the SAME, now-dead Engine to the remount —
 * so the click's `initialize()` posted a Comlink message to a terminated
 * worker, never resolved, and the UI sat at `downloading` 0 % forever with no
 * error. Engine's lifetime is the component's, not the effect's.
 */
describe("StrictMode double-mount (DEV) — model load must survive the remount", () => {
  function engineInstances(): FakeEngineInstance[] {
    return (Engine as unknown as { instances: FakeEngineInstance[] }).instances;
  }

  it("keeps the single Engine (and its transcription worker) alive across the remount", async () => {
    const before = engineInstances().length;
    render(
      <StrictMode>
        <App clock={silentClock} />
      </StrictMode>,
    );
    await flush();

    // One Engine for the component's lifetime — the ref singleton is not
    // re-created on the remount, so it must not be torn down by one either.
    expect(engineInstances().length - before).toBe(1);
    expect(latestEngine().dispose).not.toHaveBeenCalled();

    // And the click still drives a LIVE worker through to `ready`.
    fireEvent.click(screen.getByRole("button", { name: "Modell laden" }));
    expect(latestEngine().load).toHaveBeenCalledTimes(1);
    act(() => latestEngine().setStatus("ready", { progress: 1 }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Aufnahme starten" })).toBeInTheDocument(),
    );

    // Segment stream: subscribed on remount, and the first mount's
    // subscription was cleaned up — the block must land exactly once.
    act(() => latestEngine().emitSegment({ text: "Hallo Welt", startMs: 0, endMs: 900 }));
    expect(latestTranscriptStore().size).toBe(1);
  });
});

/**
 * Regression lock for hardware test 01, finding 1: the first
 * press of the red button asked for the MICROPHONE and then popped the folder
 * picker mid-start — two system dialogs, in the wrong order, with nothing on
 * screen explaining them. Record mode is folder-first now (like meeting mode
 * always was): the screen offers the setup step, that one click does folder →
 * mic, and the red button afterwards only starts.
 */
describe("record mode setup order (hardware test 01, finding 1)", () => {
  it("takes the folder before the mic, instructs on screen, and starts without any dialog", async () => {
    const order: string[] = [];
    createFileSinkMock.mockImplementationOnce(async () => {
      order.push("folder");
      return {
        kind: "live-mirror",
        name: "Testordner",
        openFile: vi.fn(async () => fakeAppendableFile()),
      } as never;
    });
    getUserMediaMock.mockImplementationOnce(async () => {
      order.push("mic");
      return fakeStream("mic");
    });

    renderApp();
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Modell laden" }));
    act(() => latestEngine().setStatus("ready", { progress: 1 }));
    await waitFor(() => expect(deviceState()).toBe("ready"));

    // Nothing to press yet: the red button is gated until a folder exists, and
    // the screen says what to do instead.
    expect(screen.getByRole("button", { name: "Aufnahme starten" })).toBeDisabled();
    const setup = screen.getByRole("button", { name: "Speicherort wählen" });

    fireEvent.click(setup);
    await waitFor(() => expect(getUserMediaMock).toHaveBeenCalled());
    expect(order).toEqual(["folder", "mic"]); // …in THAT order — the whole point

    // Now the screen names the remaining step and the button is live.
    expect(screen.getByText(/roten Knopf in der Mitte die Aufnahme starten/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Aufnahme starten" })).not.toBeDisabled();

    // Starting opens NO picker any more (the sink is already open).
    createFileSinkMock.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
    await waitFor(() => expect(deviceState()).toBe("recording"));
    expect(createFileSinkMock).not.toHaveBeenCalled();
  });
});

/**
 * Hardware test 01, finding 2 — "ask for the storage location every time".
 * The `DeviceKnob` that used to carry the reset (and the mid-recording abort)
 * is gone (owner feedback, 2026-07-26: one control too many next to "clear
 * with refresh"). What must NOT go with it is finding 2's guarantee, so this
 * locks the replacement path: the "clear with refresh" engraving IS reachable
 * from the finished-recording screen, and a reload is what drops the previous
 * session's folder.
 */
describe("finding 2: a finished recording still has a way back to a fresh storage location", () => {
  const realLocation = window.location;
  let reloadMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    reloadMock = vi.fn();
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...realLocation, reload: reloadMock },
    });
  });

  afterEach(() => {
    Object.defineProperty(window, "location", { configurable: true, value: realLocation });
  });

  it("the engraving is offered on the stopped screen and reloads from there", async () => {
    await reachReady();

    fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
    await waitFor(() => expect(deviceState()).toBe("recording"));
    act(() => latestEngine().emitSegment({ text: "Hallo Welt", startMs: 0, endMs: 900 }));
    fireEvent.click(screen.getByRole("button", { name: "Aufnahme stoppen" }));
    await waitFor(() => expect(deviceState()).toBe("stopped"));

    // Without this the finished screen would be a dead end: the red button is
    // still live there and would append a second recording into the FIRST
    // one's `transkript.*` files.
    fireEvent.click(screen.getByRole("button", { name: "Löschen & neu laden" }));
    await waitFor(() => expect(reloadMock).toHaveBeenCalledTimes(1));
  });
});

/**
 * Firefox/Safari fallback-honesty fix (owner-reported bug): Firefox has no
 * File System Access API, so `createFileSink()` (`fileSink.ts`) always
 * resolves to the OPFS `FallbackSink` — no folder picker ever shown. Before
 * this fix, App still read that exactly like a chosen folder
 * ("Speicherort gewählt" ("storage location chosen") / "Speicherort gesetzt" ("location set")), and the resulting files
 * had no way back out of the browser. These tests exercise the two halves of
 * the fix through the SAME `App` wiring the other tests here drive: (a) the
 * honest copy on the setup screen + `Steps`, sourced from `sinkIsFallback`;
 * (b) the end-of-session download section on `StoppedScreen`, sourced from
 * `collectDownloads` reading `coordinator.sink`.
 */
describe("Firefox/Safari fallback-honesty fix", () => {
  it('shows honest "kein Ordner-Zugriff" ("no folder access") copy instead of "Speicherort gewählt" ("storage location chosen") when createFileSink resolves the fallback sink', async () => {
    createFileSinkMock.mockImplementationOnce(
      async () =>
        ({
          kind: "fallback",
          name: undefined,
          openFile: vi.fn(async () => fakeAppendableFile()),
        }) as never,
    );

    renderApp();
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Modell laden" }));
    act(() => latestEngine().setStatus("ready", { progress: 1 }));
    await waitFor(() => expect(deviceState()).toBe("ready"));

    fireEvent.click(screen.getByRole("button", { name: "Speicherort wählen" }));
    await waitFor(() => expect(getUserMediaMock).toHaveBeenCalled());

    // The honest fallback note, not the old dishonest default.
    expect(
      screen.getByText(
        "Kein direkter Ordner-Zugriff in diesem Browser — die Dateien gibt es am Ende als Download. Mikrofon freigegeben.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("Speicherort gewählt. Mikrofon freigegeben."),
    ).not.toBeInTheDocument();
    // `Steps` (footer) tells the same honest story, not "Speicherort gesetzt" ("location set").
    expect(screen.getByText("Kein Ordner-Zugriff — im Browser gespeichert")).toBeInTheDocument();
    // The record button still unlocks — a fallback sink is fully functional,
    // only its messaging changed (hasOutputTarget stays true).
    expect(screen.getByRole("button", { name: "Aufnahme starten" })).not.toBeDisabled();
  });
});

describe("Firefox/Safari fallback-honesty fix", () => {
  it("offers a download link for every trapped file once a fallback session stops", async () => {
    await reachReady();

    const fallbackFiles = new Map<string, Blob>([
      ["transkript.txt", new Blob(["hallo welt"], { type: "text/plain" })],
    ]);
    // Simulates what the REAL `RecordingCoordinator` retains as `.sink` once
    // `start()` resolves with a fallback sink (or a live-mirror sink that
    // degraded mid-session, R7 edge case — same `kind`/shape either way from
    // `App.tsx`'s `collectDownloads` point of view). Set BEFORE the start
    // click so it's already in place once `coordinator.start()`'s mock
    // resolves — matching the real coordinator's own timing.
    (latestCoordinator() as unknown as { sink: unknown }).sink = {
      kind: "fallback",
      collectDownloads: vi.fn(async () => fallbackFiles),
    };

    fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
    await waitFor(() => expect(deviceState()).toBe("recording"));
    fireEvent.click(screen.getByRole("button", { name: "Aufnahme stoppen" }));
    await waitFor(() => expect(deviceState()).toBe("stopped"));

    await waitFor(() =>
      expect(screen.getByRole("link", { name: "transkript.txt" })).toBeInTheDocument(),
    );
    // `Steps`' finalize step matches too: "im Browser gespeichert" ("saved in the browser"), not
    // "Gespeichert in …" ("Saved in …") (no folder name — nothing was ever chosen).
    expect(screen.getByText("Im Browser gespeichert — Download unten")).toBeInTheDocument();
  });
});

/**
 * U5 (KTD8/KTD9/KTD10, plan `2026-07-25-007`) — the "i" info button next to
 * `LocaleSwitch` and the info view it opens. `InfoView.test.tsx` covers the
 * view's own content (prompts, filenames, KTD10 sentence, copy buttons,
 * element counts); these tests cover the App-level wiring the plan calls
 * out specifically: visibility per `deviceState`, that opening it does NOT
 * change `deviceState` (every `deviceState()` assertion above this point
 * stays valid), and `Escape`. It used to also cover the "heikelster Punkt"
 * that Space could not start a recording while the info view was open — that
 * test is gone with the Space control itself (owner decision 2026-08-15);
 * the surviving click counterpart below (a click on the RecordButton while
 * the info view is open does nothing) covers the same intent for the input
 * channel that remains.
 */
describe("U5: info entry point + info pop-up", () => {
  // The whole suite is pinned to German by default (`vitest.setup.ts`); the
  // one test below that moves the locale (`setLocale('fr')`) restores it
  // here, so it can't leak into whichever test file runs after this one —
  // same discipline `length.test.ts`/`LocaleSwitch.test.tsx` already take.
  afterEach(() => setLocale("de"));

  it('the "How it works" engraving is visible on idle', async () => {
    renderApp();
    await flush();
    expect(deviceState()).toBe("idle");
    expect(screen.getByRole("button", { name: "So funktioniert es" })).toBeInTheDocument();
  });

  it('the "How it works" engraving is visible while the device rests (ready, stopped) and gone while recording', async () => {
    await reachReady();
    expect(deviceState()).toBe("ready");
    expect(screen.getByRole("button", { name: "So funktioniert es" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
    await waitFor(() => expect(deviceState()).toBe("recording"));
    expect(screen.queryByRole("button", { name: "So funktioniert es" })).toBeNull();

    // Back on `stopped` it returns: both engravings share one visibility rule
    // ("the device is at rest"), and the pop-up is a modal now — reading it
    // over the finished transcript interrupts nothing.
    fireEvent.click(screen.getByRole("button", { name: "Aufnahme stoppen" }));
    await waitFor(() => expect(deviceState()).toBe("stopped"));
    expect(screen.getByRole("button", { name: "So funktioniert es" })).toBeInTheDocument();
  });

  it('the "How it works" engraving is absent on the recovery screen', async () => {
    findCrashCandidatesMock.mockResolvedValueOnce([
      {
        id: "sess-crash-info",
        status: "active",
        heartbeatAt: 5_000,
        lastSegmentSeq: 0,
        createdAt: 1_000,
      },
    ]);
    renderApp();
    await waitFor(() => expect(deviceState()).toBe("recovery"));
    expect(screen.queryByRole("button", { name: "So funktioniert es" })).toBeNull();
  });
});

describe("U5: info entry point + info pop-up", () => {
  afterEach(() => setLocale("de"));

  it('clicking "How it works" opens the info pop-up WITHOUT changing deviceState, and "Zurück" ("back") closes it again', async () => {
    await reachReady();
    expect(deviceState()).toBe("ready");

    fireEvent.click(screen.getByRole("button", { name: "So funktioniert es" }));
    expect(deviceState()).toBe("ready"); // KTD8 — unchanged
    expect(screen.getByText("Was hier passiert")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Zurück" }));
    expect(deviceState()).toBe("ready"); // still unchanged
    expect(screen.queryByText("Was hier passiert")).toBeNull();
    // The demo loop's screen is back (the button used to open the info view
    // is again reachable, proving `renderScreen()` fell through past the
    // `infoOpen` branch).
    expect(screen.getByRole("button", { name: "So funktioniert es" })).toBeInTheDocument();
  });

  it("Escape closes the info view; a second Escape does nothing further", async () => {
    await reachReady();
    fireEvent.click(screen.getByRole("button", { name: "So funktioniert es" }));
    expect(screen.getByText("Was hier passiert")).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(deviceState()).toBe("ready");
    expect(screen.queryByText("Was hier passiert")).toBeNull();

    // Second Escape: already closed, nothing left to do, no error, no state change.
    expect(() => fireEvent.keyDown(window, { key: "Escape" })).not.toThrow();
    expect(deviceState()).toBe("ready");
    expect(screen.queryByText("Was hier passiert")).toBeNull();
  });
});

describe("U5: info entry point + info pop-up", () => {
  afterEach(() => setLocale("de"));

  // Code-review finding 1 (four independent reviewers): the RecordButton had
  // no guard of its own against the info view — it stayed enabled and
  // clickable while the info view covered the screen, so a click there
  // started a recording behind the open info view. (There used to be a
  // sibling test here for the same defect on the Space-bar path — the
  // keydown effect's own `if (infoOpen) return;` — but owner decision
  // 2026-08-15 removed that control entirely, so only the click path
  // remains to guard.)
  it("a click on the red button while the info view is open does nothing; after closing it, the click starts normally", async () => {
    await reachReady();
    getUserMediaMock.mockClear();

    fireEvent.click(screen.getByRole("button", { name: "So funktioniert es" }));
    expect(screen.getByText("Was hier passiert")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
    expect(getUserMediaMock).not.toHaveBeenCalled();
    expect(deviceState()).toBe("ready"); // never moved to 'recording'

    fireEvent.click(screen.getByRole("button", { name: "Zurück" }));
    fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
    await waitFor(() => expect(deviceState()).toBe("recording"));
    expect(getUserMediaMock).toHaveBeenCalledTimes(1);
  });

  it('setLocale("fr") renders the info view in the foreign-language table (spot check)', async () => {
    await reachReady();
    act(() => setLocale("fr"));
    fireEvent.click(screen.getByRole("button", { name: "Comment ça marche" }));
    // U5b landed the real French table; the suite itself stays pinned to German
    // by default and `afterEach` above restores 'de'.
    expect(screen.getByText("Ce qui se passe ici")).toBeInTheDocument();
  });
});

// Code-review finding 2: `renderScreen()` has two record-mode `ready` displays
// — `RecordSetupView` (with the U6 consent sentence) and a fall-through demo
// display for a session whose folder is already set but which never (re-)
// entered `RecordSetupView`'s `ready` branch (its own comment: "a
// restored-folder session never passes through RecordSetupView"). That
// fall-through is reached here the same way `startRecording`'s own catch
// reaches it for real — a `liveCapture.start()` failure lands back on `ready`
// with `hasOutputTarget` still true but `setupHint` already cleared, which is
// exactly the branch condition (`!hasOutputTarget || setupHint` both false)
// that skips `RecordSetupView`.
describe("code-review finding 2: consent note on the fall-through ready display", () => {
  it("shows the consent sentence on the fall-through demo-loop ready display too, not only in RecordSetupView", async () => {
    await reachReady();

    latestLiveCapture().start.mockRejectedValueOnce(new Error("boom"));
    fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
    await waitFor(() => expect(deviceState()).toBe("ready"));

    // Confirm this really is the fall-through display, not `RecordSetupView`'s
    // `ready` branch: only the latter prints `setup.readyMessage`.
    expect(
      screen.queryByText("Bereit. Mit dem roten Knopf in der Mitte die Aufnahme starten."),
    ).toBeNull();

    expect(
      screen.getByText(
        "Mit dem Start bestätigst du: Alle Teilnehmenden wissen von der Aufnahme und sind einverstanden.",
      ),
    ).toBeInTheDocument();
  });
});

/**
 * Owner feedback (2026-07-26): the record button punches through the screen's
 * bottom edge, so whatever renders LAST on a ready display gets cut in half.
 * The consent sentence (R11) is the line that must stay readable, so it and
 * the transcription-language dropdown swapped places on BOTH ready displays.
 * A DOM-order lock, because nothing else in the suite would notice the two
 * silently swapping back.
 */
describe("owner feedback: the consent sentence sits ABOVE the language dropdown on both ready displays", () => {
  function consentPrecedesLanguageSelect() {
    const consent = screen.getByText(
      "Mit dem Start bestätigst du: Alle Teilnehmenden wissen von der Aufnahme und sind einverstanden.",
    );
    const language = screen.getByLabelText("Sprache der Aufnahme");
    // Node.DOCUMENT_POSITION_FOLLOWING (4): `language` comes after `consent`.
    return (consent.compareDocumentPosition(language) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
  }

  it("RecordSetupView ready branch", async () => {
    await reachReady();
    expect(
      screen.getByText("Bereit. Mit dem roten Knopf in der Mitte die Aufnahme starten."),
    ).toBeInTheDocument();
    expect(consentPrecedesLanguageSelect()).toBe(true);
  });

  it("fall-through demo-loop ready display", async () => {
    await reachReady();
    latestLiveCapture().start.mockRejectedValueOnce(new Error("boom"));
    fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
    await waitFor(() => expect(deviceState()).toBe("ready"));

    expect(
      screen.queryByText("Bereit. Mit dem roten Knopf in der Mitte die Aufnahme starten."),
    ).toBeNull();
    expect(consentPrecedesLanguageSelect()).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// App's own wiring: recovery resolution, cancelled pickers, the keyboard, the
// wake lock and the Annotation controls — pinned through what a person sees
// and through the calls the mocked ports receive.
// ---------------------------------------------------------------------------

const crashCandidateRecord: SessionRecord = {
  id: "sess-crash-2",
  status: "active",
  heartbeatAt: 5_000,
  lastSegmentSeq: 0,
  createdAt: 1_000,
};

/** `FakeSessionStoreInstance` does not declare `closeSession`; the fake has it, so cast once here. */
function closeSessionOfLatestStore(): ReturnType<typeof vi.fn> {
  return (latestSessionStore() as unknown as { closeSession: ReturnType<typeof vi.fn> })
    .closeSession;
}

describe("recovery resolution: what the store and the transcript are told", () => {
  it('"Verwerfen" ("Discard") closes exactly the offered Session Record in the store', async () => {
    findCrashCandidatesMock.mockResolvedValueOnce([crashCandidateRecord]);
    renderApp();
    await waitFor(() => expect(deviceState()).toBe("recovery"));

    fireEvent.click(screen.getByRole("button", { name: "Verwerfen" }));

    await waitFor(() => expect(closeSessionOfLatestStore()).toHaveBeenCalledTimes(1));
    expect(closeSessionOfLatestStore()).toHaveBeenCalledWith(
      crashCandidateRecord.id,
      expect.any(Number),
    );
  });

  it('"Fortsetzen" ("Resume") does not close the Session Record itself', async () => {
    findCrashCandidatesMock.mockResolvedValueOnce([crashCandidateRecord]);
    renderApp();
    await waitFor(() => expect(deviceState()).toBe("recovery"));

    fireEvent.click(screen.getByRole("button", { name: "Fortsetzen" }));

    await waitFor(() => expect(recoverSessionMock).toHaveBeenCalledTimes(1));
    expect(closeSessionOfLatestStore()).not.toHaveBeenCalled();
  });

  it("a crash candidate that cannot be recovered leaves the offer without landing on the stopped screen", async () => {
    findCrashCandidatesMock.mockResolvedValueOnce([crashCandidateRecord]);
    recoverSessionMock.mockResolvedValueOnce(null);
    renderApp();
    await waitFor(() => expect(deviceState()).toBe("recovery"));
    act(() => latestEngine().setStatus("ready", { progress: 1 }));

    fireEvent.click(screen.getByRole("button", { name: "Fortsetzen" }));

    await waitFor(() => expect(deviceState()).not.toBe("recovery"));
    expect(deviceState()).toBe("ready");
    expect(screen.queryByRole("button", { name: "Fortsetzen" })).toBeNull();
  });
});

describe("recovery resolution: which crash candidate is offered", () => {
  it("with several crash candidates the first one is offered", async () => {
    findCrashCandidatesMock.mockResolvedValueOnce([
      crashCandidateRecord,
      { ...crashCandidateRecord, id: "sess-crash-3" },
    ]);
    renderApp();
    await waitFor(() => expect(deviceState()).toBe("recovery"));

    fireEvent.click(screen.getByRole("button", { name: "Verwerfen" }));

    await waitFor(() =>
      expect(closeSessionOfLatestStore()).toHaveBeenCalledWith(
        crashCandidateRecord.id,
        expect.any(Number),
      ),
    );
    expect(closeSessionOfLatestStore()).toHaveBeenCalledTimes(1);
  });
});

describe("File Import and Local Recording: a cancelled folder picker", () => {
  it("keeps the picked file parked, and the next folder pick still launches it", async () => {
    await reachReadyWithoutFolder();
    fireEvent.click(screen.getByRole("button", { name: "Datei wählen" }));
    const chooseLocation = await screen.findByRole("button", { name: "Speicherort wählen" });

    createFileSinkMock.mockRejectedValueOnce(new DOMException("closed", "AbortError"));
    fireEvent.click(chooseLocation);
    await flush();

    expect(postHocRunMock).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Speicherort wählen" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Speicherort wählen" }));
    await waitFor(() => expect(postHocRunMock).toHaveBeenCalledTimes(1));
  });

  it("in Local Recording stays on the folder step and does not ask for the microphone", async () => {
    renderApp();
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Modell laden" }));
    act(() => latestEngine().setStatus("ready", { progress: 1 }));
    const chooseLocation = await screen.findByRole("button", { name: "Speicherort wählen" });

    createFileSinkMock.mockRejectedValueOnce(new DOMException("closed", "AbortError"));
    fireEvent.click(chooseLocation);
    await flush();

    expect(screen.getByRole("button", { name: "Speicherort wählen" })).toBeInTheDocument();
    expect(getUserMediaMock).not.toHaveBeenCalled();
  });
});

// Lives here, not in `App.recovery.test.tsx`: that harness has no import path
// (no file-picker or post-hoc mock). The latch-only case after a refused
// microphone is already pinned there ("one-shot latch — mic-denied").
describe("File Import: a late crash-candidate lookup", () => {
  it("is refused once an import has been started", async () => {
    // Hand-held promise: this suite has no shared `deferred()` helper.
    let resolveLookup!: (records: SessionRecord[]) => void;
    findCrashCandidatesMock.mockReturnValueOnce(
      new Promise<SessionRecord[]>((resolve) => {
        resolveLookup = resolve;
      }),
    );
    await reachReady();
    fireEvent.click(screen.getByRole("radio", { name: "Datei laden" }));
    fireEvent.click(screen.getByRole("button", { name: "Datei wählen" }));
    await waitFor(() => expect(postHocRunMock).toHaveBeenCalledTimes(1));

    await act(async () => {
      resolveLookup([crashCandidateRecord]);
      await Promise.resolve();
    });
    await flush();

    expect(deviceState()).not.toBe("recovery");
    expect(screen.queryByRole("button", { name: "Fortsetzen" })).toBeNull();
  });
});

describe("the info view and the keyboard", () => {
  it("a key other than Escape leaves the info view open", async () => {
    await reachReady();
    fireEvent.click(screen.getByRole("button", { name: "So funktioniert es" }));

    fireEvent.keyDown(window, { key: "Enter" });
    fireEvent.keyDown(window, { key: "Esc" });

    expect(screen.getByText("Was hier passiert")).toBeInTheDocument();
  });
});

/**
 * The harness offers no other way to the `WakeLockController` fake: the
 * controller hands it to the RecordingCoordinator as `deps.wakeLock`. Breaks
 * if the controller stops passing the wake lock through.
 */
function wakeLockHandle(): ReturnType<typeof vi.fn> {
  return (
    latestCoordinator().deps as unknown as {
      wakeLock: { handleVisibilityChange: ReturnType<typeof vi.fn> };
    }
  ).wakeLock.handleVisibilityChange;
}

function showPage(state: "hidden" | "visible") {
  const spy = vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  spy.mockRestore();
}

describe("wake lock follows the page visibility", () => {
  it("passes each visibility change on to the wake lock", async () => {
    vi.mocked(getBrowserWakeLockProvider).mockReturnValueOnce({} as never);
    renderApp();
    await flush();

    showPage("hidden");
    showPage("visible");

    expect(wakeLockHandle().mock.calls).toEqual([["hidden"], ["visible"]]);
  });

  it("a wake lock that rejects on a visibility change reports nothing", async () => {
    vi.mocked(getBrowserWakeLockProvider).mockReturnValueOnce({} as never);
    renderApp();
    await flush();
    wakeLockHandle().mockRejectedValueOnce(new Error("lock refused"));

    showPage("hidden");
    await flush();

    // Oracle: Vitest fails the run on an unhandled rejection; the status line
    // would also show the backstop's code.
    expect(document.querySelector(".run-status__code")).toBeNull();
  });
});

describe("wake lock: the visibility listener's lifetime and guard", () => {
  it("stops listening for visibility changes once the app is unmounted", async () => {
    vi.mocked(getBrowserWakeLockProvider).mockReturnValueOnce({} as never);
    const { unmount } = renderApp();
    await flush();
    const handle = wakeLockHandle();

    unmount();
    showPage("hidden");

    expect(handle).not.toHaveBeenCalled();
  });

  it("without a wake lock provider a visibility change is ignored, with no error on the status line", async () => {
    renderApp();
    await flush();

    showPage("hidden");
    await flush();

    // Without the provider guard the listener would throw on the missing wake
    // lock, and the app's own error backstop would put its code on the line.
    expect(document.querySelector(".run-status__code")).toBeNull();
    expect(deviceState()).toBe("idle");
  });
});

describe("speaker count chips and renaming after Annotation", () => {
  async function reachStoppedWithTranscript() {
    await reachReady();
    latestCoordinator().sink = { kind: "live-mirror" };
    fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
    await waitFor(() => expect(deviceState()).toBe("recording"));
    act(() => latestEngine().emitSegment({ text: "Hallo Welt", startMs: 0, endMs: 900 }));
    fireEvent.click(screen.getByRole("button", { name: "Aufnahme stoppen" }));
    await waitFor(() => expect(deviceState()).toBe("stopped"));
  }

  const aligned = [{ text: "Hallo Welt", startMs: 0, endMs: 900, speaker: 0 }];

  it("a chosen speaker count is handed to the Annotation run", async () => {
    await reachStoppedWithTranscript();

    fireEvent.click(await screen.findByRole("button", { name: "3" }));
    expect(screen.getByRole("button", { name: "3" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "Sprecher erkennen" }));

    await waitFor(() => expect(runDiarizationMock).toHaveBeenCalledTimes(1));
    expect(runDiarizationMock.mock.calls[0][0]).toMatchObject({ knownSpeakerCount: 3 });
  });

  it('"Auto" takes a previously chosen count back', async () => {
    await reachStoppedWithTranscript();

    fireEvent.click(await screen.findByRole("button", { name: "5" }));
    expect(screen.getByRole("button", { name: "5" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "Auto" }));
    expect(screen.getByRole("button", { name: "Auto" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "5" })).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(screen.getByRole("button", { name: "Sprecher erkennen" }));

    await waitFor(() => expect(runDiarizationMock).toHaveBeenCalledTimes(1));
    expect(runDiarizationMock.mock.calls[0][0].knownSpeakerCount).toBeUndefined();
  });

  it("a renamed speaker is written into the exported speaker transcript again", async () => {
    await reachStoppedWithTranscript();
    runDiarizationMock.mockResolvedValueOnce({ aligned, timeline: [], diarized: true });
    fireEvent.click(await screen.findByRole("button", { name: "Sprecher erkennen" }));
    await waitFor(() => expect(writeSpeakerTranscriptsMock).toHaveBeenCalledTimes(1));

    fireEvent.change(await screen.findByLabelText("Name für Sprecher 1"), {
      target: { value: "Anna" },
    });

    await waitFor(() => expect(writeSpeakerTranscriptsMock).toHaveBeenCalledTimes(2));
    expect(screen.getByDisplayValue("Anna")).toBeInTheDocument();
    const options = writeSpeakerTranscriptsMock.mock.calls[1][2];
    expect(options?.speakerName?.(0)).toBe("Anna");
  });
});
