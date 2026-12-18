import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { act } from "react";
import { expect, vi } from "vitest";
import App, { type AppProps } from "./App";
import { findCrashCandidates } from "./App.main.fakes.harness";
import { LiveCapture } from "./audio/liveCapture";
import { Engine } from "./engine/engine";
import { createFileSink, deleteFallbackArtifacts } from "./output/fileSink";
import { TranscriptStore } from "./output/transcriptStore";
import { writeSpeakerTranscripts } from "./output/writeSpeakerTranscripts";
import type { Clock } from "./runtime/clock";
import { runDiarization } from "./session/diarizationRun";
import { postHocRun } from "./session/postHocRun";
import { RecordingCoordinator } from "./session/recordingCoordinator";
import { recoverSession } from "./storage/recovery";
import { SessionStore } from "./storage/sessionStore";

export interface FakeEngineInstance {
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

export interface FakeLiveCaptureInstance {
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  getLevel: ReturnType<typeof vi.fn>;
}

export interface FakeCoordinatorInstance {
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

export function latestEngine(): FakeEngineInstance {
  const instances = (Engine as unknown as { instances: FakeEngineInstance[] }).instances;
  return instances[instances.length - 1];
}
export function latestLiveCapture(): FakeLiveCaptureInstance {
  const instances = (LiveCapture as unknown as { instances: FakeLiveCaptureInstance[] }).instances;
  return instances[instances.length - 1];
}
export function latestCoordinator(): FakeCoordinatorInstance {
  const instances = (RecordingCoordinator as unknown as { instances: FakeCoordinatorInstance[] })
    .instances;
  return instances[instances.length - 1];
}

export interface FakeSessionStoreInstance {
  deleteAllSessions: ReturnType<typeof vi.fn>;
}

export function latestSessionStore(): FakeSessionStoreInstance {
  const instances = (SessionStore as unknown as { instances: FakeSessionStoreInstance[] })
    .instances;
  return instances[instances.length - 1];
}
export function latestTranscriptStore(): TranscriptStore {
  const instances = (TranscriptStore as unknown as { instances: TranscriptStore[] }).instances;
  return instances[instances.length - 1];
}

export const findCrashCandidatesMock = vi.mocked(findCrashCandidates);
export const recoverSessionMock = vi.mocked(recoverSession);
export const postHocRunMock = vi.mocked(postHocRun);
export const runDiarizationMock = vi.mocked(runDiarization);
export const writeSpeakerTranscriptsMock = vi.mocked(writeSpeakerTranscripts);
export const deleteFallbackArtifactsMock = vi.mocked(deleteFallbackArtifacts);
export const createFileSinkMock = vi.mocked(createFileSink);

export function fakeStream(id = "stream"): MediaStream {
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

// jsdom's rAF is a real timer; `VuMeter`'s first tick renders outside `act()`.
// Nothing reads the fill, so the callback is never invoked. `setInterval` must
// NOT be stubbed globally (RTL's `waitFor` polls with it); `silentClock` below
// covers it. 150 isolated runs with both: 150/150 green.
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

export let getUserMediaMock: ReturnType<typeof vi.fn>;

export function setUpAppHarness() {
  vi.clearAllMocks();
  stubMatchMedia(true);
  stubRequestAnimationFrame();

  getUserMediaMock = vi.fn(async () => fakeStream("mic"));
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: getUserMediaMock },
  });
}

export function tearDownAppHarness() {
  cleanup();
  document.body.innerHTML = "";
}

/** `<main className="device" data-state={deviceState}>` — the one reliable,
 * virtualization-independent hook for asserting App's current screen state
 * (`LiveTranscript`/`SpeakerView` are virtualized and don't reliably render
 * row text under jsdom's zero-height layout — see `StoppedScreen.test.tsx`). */
export function deviceState(): string | null {
  return screen.getByRole("main").getAttribute("data-state");
}

export async function flush() {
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
// nothing under test.
export const silentClock: Clock = {
  now: () => 0,
  setInterval: () => 0,
  clearInterval: () => {},
};

/** Renders `<App />` with the silent clock above, applied at every call site
 * in this file (U1). */
export function renderApp(props: Partial<AppProps> = {}) {
  return render(<App clock={silentClock} {...props} />);
}

/** Renders App, loads the model, and drives Engine's fake FSM
 * idle -> downloading -> ready (mirroring the real `load()` -> `initialize()`
 * flow), then walks the folder-first setup step (hardware test 01, findings 1 +
 * 2: no folder is ever restored silently any more, so every session picks its
 * storage location — and the mic permission — via `RecordSetupView` before the
 * record button unlocks). Ends with the record button enabled. */
export async function reachReady() {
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
export async function reachReadyWithoutFolder() {
  renderApp();
  await flush();
  fireEvent.click(screen.getByRole("button", { name: "Modell laden" }));
  act(() => latestEngine().setStatus("ready", { progress: 1 }));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Speicherort wählen" })).toBeInTheDocument(),
  );
  fireEvent.click(screen.getByRole("radio", { name: "Datei laden" }));
}
