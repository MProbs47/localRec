// @vitest-environment jsdom
/**
 * Plan 009b, U3: App-level wiring tests for the unified error channel — one
 * `Problem[]` (`./diagnostics/problem.ts`) replacing the seven separate error
 * states `App.tsx` used to carry. Every `ProblemCode` App can actually
 * produce gets at least one test here, asserting the VISIBLE outcome
 * (status-line text + code, error-screen content + code, or the stopped
 * screen's speaker-unavailable line + code) — `APP_CRASHED` is covered
 * separately in `ErrorBoundary.test.tsx` (it never reaches this component's
 * `problems` state; the boundary is a wholly separate render path).
 *
 * Mirrors `App.test.tsx`'s fakes/harness style (read that file for the full
 * rationale behind each mock) rather than importing from it — its helpers
 * are file-local, so this file replicates the minimum needed to drive the
 * scenarios below. `vitest.setup.ts` pins the locale to 'de' for the whole
 * suite, so every expected string below is the German `problem.*`/`error.*`/
 * `runStatus.*` table entry, read as an independent oracle.
 */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import App, { type AppProps, reportPassGaps } from "./App";
import { AudioDecodeError } from "./audio/audioDecode";
import { LiveCapture } from "./audio/liveCapture";
import { captureSystemAudio, SystemAudioError } from "./audio/systemAudio";
import { createDiagnosticsJournal } from "./diagnostics/journal";
import type { Problem } from "./diagnostics/problem";
import { Engine } from "./engine/engine";
import type { Clock } from "./runtime/clock";
import { runDiarization } from "./session/diarizationRun";
import { postHocRun } from "./session/postHocRun";
import { RecordingCoordinator } from "./session/recordingCoordinator";
import { findCrashCandidates } from "./storage/recovery";

// ---------------------------------------------------------------------------
// Mocks — same shape as App.test.tsx's, trimmed to what these scenarios need.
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
  const actual = await importOriginal<typeof import("./audio/systemAudio")>();
  return {
    ...actual,
    canCaptureSystemAudio: vi.fn(() => true),
    captureSystemAudio: vi.fn(
      async () => ({ id: "system-stream", getTracks: () => [] }) as unknown as MediaStream,
    ),
  };
});

vi.mock("./audio/recorder", () => ({
  startOpusRecorder: vi.fn((_stream: unknown, options: { onChunk: (b: Blob) => void }) => {
    options.onChunk(new Blob(["chunk"], { type: "audio/webm" }));
    return { stop: vi.fn() };
  }),
}));

vi.mock("./session/postHocRun", () => ({
  postHocRun: vi.fn(async () => ({
    rangeCount: 0,
    timeline: null,
    emptyRanges: 0,
    failedRanges: 0,
    diarizationError: null,
  })),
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

// ---------------------------------------------------------------------------
// Typed accessors + harness (mirrors App.test.tsx).
// ---------------------------------------------------------------------------

interface FakeEngineInstance {
  load: ReturnType<typeof vi.fn>;
  startLive: ReturnType<typeof vi.fn>;
  stopLive: ReturnType<typeof vi.fn>;
  diarizer: ReturnType<typeof vi.fn>;
  setStatus: (status: string, patch?: { progress?: number; error?: string | null }) => void;
  emitSegment: (message: { text: string; startMs: number; endMs: number }) => void;
}
interface FakeLiveCaptureInstance {
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
}
interface FakeCoordinatorInstance {
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  readRecordedAudio: ReturnType<typeof vi.fn>;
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

const findCrashCandidatesMock = vi.mocked(findCrashCandidates);
const runDiarizationMock = vi.mocked(runDiarization);
const postHocRunMock = vi.mocked(postHocRun);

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
  postHocRunMock.mockResolvedValue({
    rangeCount: 0,
    timeline: null,
    emptyRanges: 0,
    failedRanges: 0,
    diarizationError: null,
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

async function reachReady(props: Partial<AppProps> = {}) {
  renderApp(props);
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

/** Reaches the "Online Meeting" ready screen, folder already chosen. */
async function reachMeetingReady() {
  renderApp();
  await flush();
  fireEvent.click(screen.getByRole("button", { name: "Modell laden" }));
  act(() => latestEngine().setStatus("ready", { progress: 1 }));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Speicherort wählen" })).toBeInTheDocument(),
  );
  fireEvent.click(screen.getByRole("radio", { name: "Online Meeting" }));
  fireEvent.click(await waitFor(() => screen.getByRole("button", { name: "Ordner wählen" })));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Aufnahme starten" })).not.toBeDisabled(),
  );
}

async function startRecording() {
  fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
  await waitFor(() => expect(deviceState()).toBe("recording"));
}

async function stopRecording() {
  fireEvent.click(screen.getByRole("button", { name: "Aufnahme stoppen" }));
  await waitFor(() => expect(deviceState()).toBe("stopped"));
}

/** The raw code shown alongside the RunStatus message (`.run-status__code`). */
function runStatusCode(): string | null {
  return document.querySelector(".run-status__code")?.textContent ?? null;
}
function runStatusMessage(): string | null {
  return document.querySelector(".run-status__message")?.textContent ?? null;
}

/**
 * Waits for the RunStatus line to show `message`/`code` — `reportProblem`'s
 * two state updates (`setProblems`, plus whatever else the same catch/effect
 * touches) are same-tick React updates and normally land in one commit, but
 * asserting through `waitFor` rather than a bare `expect` right after another
 * `waitFor` is the same robustness `App.test.tsx` itself uses for this exact
 * kind of assertion (see its "the persistence warning is sticky" describe
 * block) — cheap insurance against a scheduling edge case under load.
 */
async function expectRunStatus(message: string, code: string) {
  await waitFor(() => expect(runStatusMessage()).toBe(message));
  expect(runStatusCode()).toBe(code);
}

// ---------------------------------------------------------------------------
// Fatal problems — ErrorScreen.
// ---------------------------------------------------------------------------

describe("MODEL_LOAD_FAILED", () => {
  it("shows the model-load headline, the engine error as detail, and the code", async () => {
    renderApp();
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Modell laden" }));
    act(() => latestEngine().setStatus("failed", { error: "network down" }));

    await waitFor(() => expect(deviceState()).toBe("error"));
    expect(document.querySelector(".first-run__message")?.textContent).toBe(
      "Modell konnte nicht geladen werden.",
    );
    expect(document.querySelector(".first-run__error-detail")?.textContent).toBe("network down");
    expect(document.querySelector(".first-run__error-code")?.textContent).toBe("MODEL_LOAD_FAILED");
  });
});

describe("IMPORT_FAILED", () => {
  it("an uncoded import failure shows the import headline, the raw message, and the code", async () => {
    await reachReady();
    fireEvent.click(screen.getByRole("radio", { name: "Datei laden" }));
    postHocRunMock.mockRejectedValueOnce(new Error("irgendein Absturz"));

    fireEvent.click(screen.getByRole("button", { name: "Datei wählen" }));

    await waitFor(() => expect(deviceState()).toBe("error"));
    expect(document.querySelector(".first-run__message")?.textContent).toBe(
      "Verarbeitung fehlgeschlagen.",
    );
    expect(document.querySelector(".first-run__error-detail")?.textContent).toBe(
      "irgendein Absturz",
    );
    expect(document.querySelector(".first-run__error-code")?.textContent).toBe("IMPORT_FAILED");
  });
});

describe("AUDIO_EMPTY_FILE / AUDIO_DECODE_REJECTED / AUDIO_NO_AUDIO_TRACK", () => {
  it.each([
    ["AUDIO_EMPTY_FILE", "Die ausgewählte Datei enthält kein Audio."] as const,
    [
      "AUDIO_DECODE_REJECTED",
      "Diese Datei konnte nicht geöffnet werden, oder ihr Audio-Codec lässt sich in diesem Browser nicht dekodieren.",
    ] as const,
    ["AUDIO_NO_AUDIO_TRACK", "Diese Datei enthält keine Audiospur, die sich lesen lässt."] as const,
  ])(
    "%s: shows the code, the localized one-liner, and a copy button carrying the diagnostics report",
    async (code, expectedMessage) => {
      await reachReady();
      fireEvent.click(screen.getByRole("radio", { name: "Datei laden" }));
      postHocRunMock.mockRejectedValueOnce(
        new AudioDecodeError(code, "technical message", {
          details: "localRec audio decode report\ncodecs: aac-lc=no",
        }),
      );

      fireEvent.click(screen.getByRole("button", { name: "Datei wählen" }));

      await waitFor(() => expect(deviceState()).toBe("error"));
      expect(document.querySelector(".first-run__error-code")?.textContent).toBe(code);
      expect(document.querySelector(".first-run__error-detail")?.textContent).toBe(expectedMessage);

      const writeText = vi.fn((_text: string) => Promise.resolve());
      Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
      fireEvent.click(screen.getByRole("button", { name: "Copy error details" }));
      const report = writeText.mock.calls[0][0] as string;
      expect(report.startsWith("localRec report")).toBe(true);
      expect(report).toContain(`code: ${code}`);
      expect(report).toContain("detail: localRec audio decode report\ncodecs: aac-lc=no");
    },
  );
});

/**
 * The defensive branch (App.tsx's `processAudioBlob` catch): `AUDIO_RANGE_READ_FAILED`
 * cannot structurally reach this catch (`postHocRun` catches it per-range),
 * but if it ever did, the guard must still land on a VISIBLE, coded failure
 * rather than a blank `ErrorScreen` (`problem === null`) or a stale earlier
 * fatal. Constructing an `AudioDecodeError` with that code through the same
 * import stub the tests above use is cheap — no contortion needed.
 */
describe("the AUDIO_RANGE_READ_FAILED defensive fallback", () => {
  it("reports IMPORT_FAILED (not a blank screen) if that structurally-impossible code ever arrives", async () => {
    await reachReady();
    fireEvent.click(screen.getByRole("radio", { name: "Datei laden" }));
    postHocRunMock.mockRejectedValueOnce(
      new AudioDecodeError("AUDIO_RANGE_READ_FAILED", "range read failed mid-run"),
    );

    fireEvent.click(screen.getByRole("button", { name: "Datei wählen" }));

    await waitFor(() => expect(deviceState()).toBe("error"));
    expect(document.querySelector(".first-run__error-code")?.textContent).toBe("IMPORT_FAILED");
    // `AudioDecodeError`'s own constructor prefixes `message` with the code
    // (`audioDecode.ts`: `super(\`${code}: ${message}\`, ...)`), so that
    // prefix is what `error.message` — and therefore `detail` — carries here.
    expect(document.querySelector(".first-run__error-detail")?.textContent).toBe(
      "AUDIO_RANGE_READ_FAILED: range read failed mid-run",
    );
  });
});

// ---------------------------------------------------------------------------
// Degraded problems — RunStatus, sticky, with the copy affordance.
// ---------------------------------------------------------------------------

describe("RECORDING_UNREADABLE", () => {
  it("shows on the status line with its code once the written recording cannot be read back", async () => {
    await reachReady();
    await startRecording();
    latestCoordinator().readRecordedAudio.mockRejectedValueOnce(new Error("opfs gone"));

    await stopRecording();

    await expectRunStatus(
      "Die aufgezeichnete Datei konnte nicht zurückgelesen werden — Transkript und Ton sind gespeichert, aber die Sprechererkennung ist für diese Aufnahme nicht möglich.",
      "RECORDING_UNREADABLE",
    );
  });
});

describe("TRANSCRIPT_WRITE_FAILED / AUDIO_WRITE_FAILED", () => {
  it("TRANSCRIPT_WRITE_FAILED shows its word-identical copy and code", async () => {
    await reachReady();
    act(() => {
      latestCoordinator().deps.onPersistenceFailure?.({
        what: "transcript",
        error: new Error("disk gone"),
      });
    });
    await expectRunStatus(
      "Achtung: Transkript wird gerade nicht mehr gespeichert.",
      "TRANSCRIPT_WRITE_FAILED",
    );
  });

  it("AUDIO_WRITE_FAILED offers the copy-report affordance — degraded severity", async () => {
    await reachReady();
    act(() => {
      latestCoordinator().deps.onPersistenceFailure?.({
        what: "audio",
        error: new Error("disk gone"),
      });
    });
    await expectRunStatus(
      "Achtung: Audio wird gerade nicht mehr gespeichert.",
      "AUDIO_WRITE_FAILED",
    );

    const writeText = vi.fn((_text: string) => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    fireEvent.click(screen.getByRole("button", { name: "Copy error details" }));
    const report = writeText.mock.calls[0][0] as string;
    expect(report.startsWith("localRec report")).toBe(true);
    expect(report).toContain("code: AUDIO_WRITE_FAILED");
  });
});

// ---------------------------------------------------------------------------
// Notice problems — RunStatus, no copy affordance.
// ---------------------------------------------------------------------------

describe("RANGE_EMPTY / RANGE_FAILED", () => {
  it("reportPassGaps reports empty ranges then failed ranges, in that order, with count/total context", () => {
    const reported: Problem[] = [];
    reportPassGaps({ emptyRanges: 2, failedRanges: 1, rangeCount: 10 }, (p) => reported.push(p));

    expect(reported).toHaveLength(2);
    expect(reported[0]).toEqual({
      code: "RANGE_EMPTY",
      severity: "notice",
      context: { count: 2, total: 10 },
    });
    expect(reported[1]).toEqual({
      code: "RANGE_FAILED",
      severity: "degraded",
      context: { count: 1, total: 10 },
    });
  });

  it("reports nothing when there are no gaps", () => {
    const reported: Problem[] = [];
    reportPassGaps({ emptyRanges: 0, failedRanges: 0, rangeCount: 10 }, (p) => reported.push(p));
    expect(reported).toHaveLength(0);
  });
});

describe("MIC_SILENT", () => {
  it("the record path reports MIC_SILENT on the status line, with its code", async () => {
    await reachReady();
    await startRecording();

    const onMicSilence = latestLiveCapture().start.mock.calls[0][0].onMicSilence as () => void;
    act(() => onMicSilence());

    await expectRunStatus(
      "Kein Signal vom Mikrofon — nur die Gegenseite wird aufgezeichnet. Aufnahme läuft weiter. Prüfe das Eingabegerät (Bluetooth-Headsets schalten beim Call gern um) und starte sonst neu.",
      "MIC_SILENT",
    );
    // Notice severity — no copy-report affordance.
    expect(screen.queryByRole("button", { name: "Copy error details" })).toBeNull();
  });

  it("the meeting path reports the IDENTICAL status-line copy", async () => {
    await reachMeetingReady();
    fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
    await waitFor(() => expect(deviceState()).toBe("recording"));

    const call =
      latestLiveCapture().start.mock.calls[latestLiveCapture().start.mock.calls.length - 1];
    const onMicSilence = call[0].onMicSilence as () => void;
    act(() => onMicSilence());

    await expectRunStatus(
      "Kein Signal vom Mikrofon — nur die Gegenseite wird aufgezeichnet. Aufnahme läuft weiter. Prüfe das Eingabegerät (Bluetooth-Headsets schalten beim Call gern um) und starte sonst neu.",
      "MIC_SILENT",
    );
  });
});

describe("RECOVERY_SCAN_FAILED", () => {
  it("a failed crash-candidate lookup reports on the status line with the raw error interpolated", async () => {
    findCrashCandidatesMock.mockRejectedValueOnce(new Error("indexeddb kaputt"));
    renderApp();
    await flush();

    await expectRunStatus(
      "Unerwarteter Fehler im Hintergrund: indexeddb kaputt",
      "RECOVERY_SCAN_FAILED",
    );
  });
});

describe("UNEXPECTED_REJECTION", () => {
  it("the unhandledrejection backstop reports on the status line with the raw error interpolated", async () => {
    renderApp();
    await flush();

    act(() => {
      window.dispatchEvent(
        new PromiseRejectionEvent("unhandledrejection", {
          promise: Promise.reject(new Error("kaboom")).catch(() => undefined) as Promise<never>,
          reason: new Error("kaboom"),
        }),
      );
    });

    await expectRunStatus("Unerwarteter Fehler im Hintergrund: kaboom", "UNEXPECTED_REJECTION");
  });
});

describe("UNEXPECTED_ERROR", () => {
  it("a synchronous throw outside the React tree reports on the status line with the raw error interpolated", async () => {
    renderApp();
    await flush();

    act(() => {
      const error = new Error("kaboom sync");
      const event = new ErrorEvent("error", { error, message: error.message });
      window.dispatchEvent(event);
    });

    await expectRunStatus("Unerwarteter Fehler: kaboom sync", "UNEXPECTED_ERROR");
  });
});

describe("RECORD_START_FAILED", () => {
  it('a failed coordinator.start() reports on the status line, back on "ready"', async () => {
    await reachReady();
    latestCoordinator().start.mockRejectedValueOnce(new Error("disk permission denied"));

    fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
    await waitFor(() => expect(deviceState()).toBe("ready"));

    await expectRunStatus(
      "Die Aufnahme konnte nicht gestartet werden — es wird nichts aufgezeichnet. Nochmals versuchen.",
      "RECORD_START_FAILED",
    );
  });

  it('a failed liveCapture.start() (the capture graph itself) ALSO reports RECORD_START_FAILED, back on "ready"', async () => {
    // The fourth C-7 site — the record path's own `liveCapture.start` catch,
    // distinct from the coordinator.start() catch above.
    await reachReady();
    latestLiveCapture().start.mockRejectedValueOnce(new Error("capture graph failed to build"));

    fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
    await waitFor(() => expect(deviceState()).toBe("ready"));

    await expectRunStatus(
      "Die Aufnahme konnte nicht gestartet werden — es wird nichts aufgezeichnet. Nochmals versuchen.",
      "RECORD_START_FAILED",
    );
  });
});

describe("MEETING_START_FAILED", () => {
  it("a failed liveCapture.start() during meeting setup reports on the status line", async () => {
    await reachMeetingReady();
    // The fake LiveCapture instance for this session already exists (App
    // constructs it once, on mount) — override its `start` for this attempt.
    latestLiveCapture().start.mockRejectedValueOnce(new Error("boom"));

    fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
    await waitFor(() => expect(deviceState()).toBe("ready"));

    await expectRunStatus(
      "Die Meeting-Aufnahme konnte nicht gestartet werden — es wird nichts aufgezeichnet. Nochmals versuchen.",
      "MEETING_START_FAILED",
    );
  });

  it("a denied microphone during meeting setup ALSO reports MEETING_START_FAILED", async () => {
    await reachMeetingReady();
    getUserMediaMock.mockRejectedValueOnce(new Error("permission denied"));

    fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
    await waitFor(() => expect(deviceState()).toBe("ready"));

    await waitFor(() => expect(runStatusCode()).toBe("MEETING_START_FAILED"));
  });
});

// ---------------------------------------------------------------------------
// DIARIZATION_SKIPPED — the stopped screen's own surface, not RunStatus.
// ---------------------------------------------------------------------------

describe("DIARIZATION_SKIPPED", () => {
  it("shows the raw reason and its code on the stopped screen when the speaker pass errors", async () => {
    await reachReady();
    await startRecording();
    act(() => latestEngine().emitSegment({ text: "Hallo Welt", startMs: 0, endMs: 900 }));
    await stopRecording();

    runDiarizationMock.mockResolvedValueOnce({
      aligned: [],
      timeline: [],
      diarized: false,
      error: new Error("embedder session died"),
    });

    fireEvent.click(await waitFor(() => screen.getByRole("button", { name: "Sprecher erkennen" })));

    expect(await screen.findByText(/Sprecher-Erkennung nicht möglich/)).toHaveTextContent(
      "embedder session died",
    );
    expect(document.querySelector(".annotation-status__code")?.textContent).toBe(
      "DIARIZATION_SKIPPED",
    );
    // DIARIZATION_SKIPPED never displaces/uses the RunStatus line.
    expect(document.querySelector(".run-status")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// ANNOTATION_BUSY — the reentrancy guard `StoppedScreen` already hides its
// own button for (see `annotate()`'s own comment in sessionController.ts).
// Reached here via two synchronous clicks on the SAME still-mounted button,
// both wrapped in one `act()` so React defers its re-render (and the button's
// removal) until after both clicks have fired — the controller publishes
// `annotation.status = 'running'` synchronously on the FIRST click, before
// either fireEvent call returns, making the SECOND click hit the guard for
// real. This is a harness-level route through the existing UI, not a new
// production seam.
// ---------------------------------------------------------------------------

describe("ANNOTATION_BUSY", () => {
  it('a second synchronous "Sprecher erkennen" ("identify speakers") press, before the button disappears, reports on the status line', async () => {
    await reachReady();
    await startRecording();
    act(() => latestEngine().emitSegment({ text: "Hallo Welt", startMs: 0, endMs: 900 }));
    await stopRecording();

    let resolveDiarization!: (result: { aligned: []; timeline: []; diarized: boolean }) => void;
    runDiarizationMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDiarization = resolve as typeof resolveDiarization;
        }),
    );

    const annotateButton = await waitFor(() =>
      screen.getByRole("button", { name: "Sprecher erkennen" }),
    );

    act(() => {
      fireEvent.click(annotateButton);
      fireEvent.click(annotateButton);
    });

    expect(runDiarizationMock).toHaveBeenCalledTimes(1); // the second call never reached runDiarization
    await expectRunStatus(
      "Die Sprechererkennung läuft bereits — ein zweiter Durchgang gleichzeitig ist nicht möglich.",
      "ANNOTATION_BUSY",
    );

    // Let the held pass resolve so nothing leaks into the next test.
    await act(async () => {
      resolveDiarization({ aligned: [], timeline: [], diarized: false });
      await Promise.resolve();
    });
  });
});

// ---------------------------------------------------------------------------
// Online Meeting start outcomes — what the person sees when system audio is
// refused. The Local Recording denial is pinned in App.test.tsx; these are the
// Online Meeting paths that leave the device on «ready» with a hint instead of
// a status line.
// ---------------------------------------------------------------------------

const captureSystemAudioMock = vi.mocked(captureSystemAudio);

const NO_AUDIO_HINT =
  'Kein Systemaudio erhalten — beim Teilen das Häkchen „Audio freigeben" setzen und erneut starten.';
const CAPTURE_FAILED_HINT = "Systemaudio konnte nicht erfasst werden.";

async function pressStartExpectingReady() {
  fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
  await flush();
  expect(deviceState()).toBe("ready");
}

describe("Online Meeting start: system audio is refused", () => {
  it.each([
    {
      cause: "a share without an audio track",
      error: new SystemAudioError("no-audio-track"),
      shown: NO_AUDIO_HINT,
    },
    {
      cause: "a failed system-audio capture",
      error: new SystemAudioError("failed"),
      shown: CAPTURE_FAILED_HINT,
    },
    {
      cause: "an error that is not a SystemAudioError",
      error: new Error("picker exploded"),
      shown: CAPTURE_FAILED_HINT,
    },
    { cause: "a cancelled share picker", error: new SystemAudioError("aborted"), shown: null },
  ])(
    "$cause leaves the device on ready, asks for no microphone and shows only the matching hint",
    async ({ error, shown }) => {
      await reachMeetingReady();
      captureSystemAudioMock.mockRejectedValueOnce(error);

      await pressStartExpectingReady();

      for (const hint of [NO_AUDIO_HINT, CAPTURE_FAILED_HINT]) {
        if (hint === shown) expect(screen.getByText(hint)).toBeInTheDocument();
        else expect(screen.queryByText(hint)).toBeNull();
      }
      expect(getUserMediaMock).not.toHaveBeenCalled();
      expect(latestLiveCapture().start).not.toHaveBeenCalled();
      expect(runStatusCode()).toBeNull();
    },
  );
});

describe("Online Meeting start: how long the hint lives", () => {
  it("a cancelled retry clears the hint left by the earlier failed attempt", async () => {
    await reachMeetingReady();
    captureSystemAudioMock.mockRejectedValueOnce(new SystemAudioError("no-audio-track"));
    await pressStartExpectingReady();
    expect(screen.getByText(NO_AUDIO_HINT)).toBeInTheDocument();

    captureSystemAudioMock.mockRejectedValueOnce(new SystemAudioError("aborted"));
    await pressStartExpectingReady();

    expect(screen.queryByText(NO_AUDIO_HINT)).toBeNull();
  });

  it("a successful retry clears the hint and records", async () => {
    await reachMeetingReady();
    captureSystemAudioMock.mockRejectedValueOnce(new SystemAudioError("no-audio-track"));
    await pressStartExpectingReady();
    expect(screen.getByText(NO_AUDIO_HINT)).toBeInTheDocument();

    await startRecording();

    expect(screen.queryByText(NO_AUDIO_HINT)).toBeNull();
  });

  it("switching the input mode drops a stale hint", async () => {
    await reachMeetingReady();
    captureSystemAudioMock.mockRejectedValueOnce(new SystemAudioError("no-audio-track"));
    await pressStartExpectingReady();

    fireEvent.click(screen.getByRole("radio", { name: "Lokale Aufnahme" }));
    fireEvent.click(screen.getByRole("radio", { name: "Online Meeting" }));

    expect(screen.queryByText(NO_AUDIO_HINT)).toBeNull();
  });
});

describe("Online Meeting start: microphone refused after the share was granted", () => {
  it("shows the same dedicated mic-denied screen as Local Recording, plus the status-line code", async () => {
    await reachMeetingReady();
    getUserMediaMock.mockRejectedValueOnce(new Error("permission denied"));

    fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
    await flush();

    expect(deviceState()).toBe("ready");
    expect(screen.getByText("Mikrofon-Zugriff abgelehnt.")).toBeInTheDocument();
    expect(runStatusCode()).toBe("MEETING_START_FAILED");
  });

  it("switching the input mode drops the mic-denied screen", async () => {
    await reachMeetingReady();
    getUserMediaMock.mockRejectedValueOnce(new Error("permission denied"));
    fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
    await flush();
    expect(screen.getByText("Mikrofon-Zugriff abgelehnt.")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("radio", { name: "Lokale Aufnahme" }));

    expect(screen.queryByText("Mikrofon-Zugriff abgelehnt.")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Failures whose cause is not an `Error` — the line must still say something.
// ---------------------------------------------------------------------------

describe("background failures with a non-Error cause", () => {
  it("an unhandled rejection with a string reason interpolates the string", async () => {
    renderApp();
    await flush();

    act(() => {
      window.dispatchEvent(
        new PromiseRejectionEvent("unhandledrejection", {
          promise: Promise.resolve() as Promise<never>,
          reason: "plain string reason",
        }),
      );
    });

    await expectRunStatus(
      "Unerwarteter Fehler im Hintergrund: plain string reason",
      "UNEXPECTED_REJECTION",
    );
  });

  it("an error event whose error is not an Error falls back to the event message", async () => {
    renderApp();
    await flush();

    act(() => {
      window.dispatchEvent(new ErrorEvent("error", { error: "not an Error", message: "msg only" }));
    });

    await expectRunStatus("Unerwarteter Fehler: msg only", "UNEXPECTED_ERROR");
  });

  it("a crash-candidate lookup rejected with a string interpolates the string", async () => {
    findCrashCandidatesMock.mockRejectedValueOnce("idb gone");
    renderApp();
    await flush();

    await expectRunStatus("Unerwarteter Fehler im Hintergrund: idb gone", "RECOVERY_SCAN_FAILED");
  });
});

describe("MODEL_LOAD_FAILED without an engine error", () => {
  it("still shows the headline and the code, with the headline repeated as the detail line", async () => {
    renderApp();
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Modell laden" }));
    act(() => latestEngine().setStatus("failed"));

    await waitFor(() => expect(deviceState()).toBe("error"));
    expect(document.querySelector(".first-run__message")?.textContent).toBe(
      "Modell konnte nicht geladen werden.",
    );
    expect(document.querySelector(".first-run__error-detail")?.textContent).toBe(
      "Modell konnte nicht geladen werden.",
    );
    expect(document.querySelector(".first-run__error-code")?.textContent).toBe("MODEL_LOAD_FAILED");
  });
});

describe("Diagnostics Journal: every reported Problem is recorded", () => {
  function stubClipboard() {
    const writeText = vi.fn((_text: string) => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    return writeText;
  }

  it("records a degraded Problem and shows it in the report copied from the status line", async () => {
    const journal = createDiagnosticsJournal({ now: () => 0 });
    await reachReady({ journal });
    act(() => {
      latestCoordinator().deps.onPersistenceFailure?.({
        what: "audio",
        error: new Error("disk gone"),
      });
    });
    await expectRunStatus(
      "Achtung: Audio wird gerade nicht mehr gespeichert.",
      "AUDIO_WRITE_FAILED",
    );

    const writeText = stubClipboard();
    fireEvent.click(screen.getByRole("button", { name: "Copy error details" }));

    const codes = journal.entries().map((entry) => entry.code);
    expect(codes).toContain("PROBLEM_REPORTED");
    const lines = (writeText.mock.calls[0][0] as string).split("\n");
    expect(lines).toContain("--- diagnostics journal ---");
    expect(lines.some((line) => /^\+0ms PROBLEM_REPORTED AUDIO_WRITE_FAILED\b/.test(line))).toBe(
      true,
    );
  });

  it("shows the journal in the report copied from the error screen", async () => {
    const journal = createDiagnosticsJournal({ now: () => 0 });
    renderApp({ journal });
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Modell laden" }));
    act(() => latestEngine().setStatus("failed", { error: "network down" }));
    await waitFor(() => expect(deviceState()).toBe("error"));

    const writeText = stubClipboard();
    fireEvent.click(screen.getByRole("button", { name: "Copy error details" }));

    const lines = (writeText.mock.calls[0][0] as string).split("\n");
    expect(lines).toContain("--- diagnostics journal ---");
    expect(lines.some((line) => /^\+0ms PROBLEM_REPORTED MODEL_LOAD_FAILED\b/.test(line))).toBe(
      true,
    );
  });
});

describe("Diagnostics Journal: the copied report is read at the click", () => {
  function copiedLines(): string[] {
    const writeText = vi.fn((_text: string) => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    fireEvent.click(screen.getByRole("button", { name: "Copy error details" }));
    return (writeText.mock.calls[0][0] as string).split("\n");
  }

  it("carries a Problem the status line dropped and an entry written after the line was drawn", async () => {
    const journal = createDiagnosticsJournal({ now: () => 0 });
    await reachReady({ journal });
    act(() => {
      latestCoordinator().deps.onPersistenceFailure?.({
        what: "audio",
        error: new Error("disk gone"),
      });
    });
    await expectRunStatus(
      "Achtung: Audio wird gerade nicht mehr gespeichert.",
      "AUDIO_WRITE_FAILED",
    );
    act(() => {
      window.dispatchEvent(
        new PromiseRejectionEvent("unhandledrejection", {
          promise: Promise.reject(new Error("kaboom")).catch(() => undefined) as Promise<never>,
          reason: new Error("kaboom"),
        }),
      );
    });
    journal.append("LIVE_WINDOW_SKIPPED", "late");

    const lines = copiedLines();

    expect(runStatusCode()).toBe("AUDIO_WRITE_FAILED");
    expect(lines.some((line) => /^\+0ms PROBLEM_REPORTED AUDIO_WRITE_FAILED\b/.test(line))).toBe(
      true,
    );
    expect(lines).toContain("+0ms PROBLEM_REPORTED UNEXPECTED_REJECTION");
    expect(lines.at(-1)).toBe("+0ms LIVE_WINDOW_SKIPPED late");
  });

  it("carries an entry written after the error screen was drawn", async () => {
    const journal = createDiagnosticsJournal({ now: () => 0 });
    renderApp({ journal });
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Modell laden" }));
    act(() => latestEngine().setStatus("failed", { error: "network down" }));
    await waitFor(() => expect(deviceState()).toBe("error"));
    journal.append("MODEL_PREFETCH_FAILED", "late");

    expect(copiedLines().at(-1)).toBe("+0ms MODEL_PREFETCH_FAILED late");
  });
});
