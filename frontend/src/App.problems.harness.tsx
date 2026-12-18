import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { act } from "react";
import { expect, vi } from "vitest";
import App, { type AppProps } from "./App";
import { findCrashCandidates } from "./App.problems.fakes.harness";
import { LiveCapture } from "./audio/liveCapture";
import { Engine } from "./engine/engine";
import type { Clock } from "./runtime/clock";
import { runDiarization } from "./session/diarizationRun";
import { postHocRun } from "./session/postHocRun";
import { RecordingCoordinator } from "./session/recordingCoordinator";

export interface FakeEngineInstance {
  load: ReturnType<typeof vi.fn>;
  startLive: ReturnType<typeof vi.fn>;
  stopLive: ReturnType<typeof vi.fn>;
  diarizer: ReturnType<typeof vi.fn>;
  setStatus: (status: string, patch?: { progress?: number; error?: string | null }) => void;
  emitSegment: (message: { text: string; startMs: number; endMs: number }) => void;
}
export interface FakeLiveCaptureInstance {
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
}
export interface FakeCoordinatorInstance {
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  readRecordedAudio: ReturnType<typeof vi.fn>;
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

export const findCrashCandidatesMock = vi.mocked(findCrashCandidates);
export const runDiarizationMock = vi.mocked(runDiarization);
export const postHocRunMock = vi.mocked(postHocRun);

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
  postHocRunMock.mockResolvedValue({
    rangeCount: 0,
    timeline: null,
    emptyRanges: 0,
    failedRanges: 0,
    diarizationError: null,
  });
}

export function tearDownAppHarness() {
  cleanup();
  document.body.innerHTML = "";
}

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

const silentClock: Clock = {
  now: () => 0,
  setInterval: () => 0,
  clearInterval: () => {},
};

export function renderApp(props: Partial<AppProps> = {}) {
  return render(<App clock={silentClock} {...props} />);
}

export async function reachReady(props: Partial<AppProps> = {}) {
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
export async function reachMeetingReady() {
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

export async function startRecording() {
  fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
  await waitFor(() => expect(deviceState()).toBe("recording"));
}

export async function stopRecording() {
  fireEvent.click(screen.getByRole("button", { name: "Aufnahme stoppen" }));
  await waitFor(() => expect(deviceState()).toBe("stopped"));
}

/** The raw code shown alongside the RunStatus message (`.run-status__code`). */
export function runStatusCode(): string | null {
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
export async function expectRunStatus(message: string, code: string) {
  await waitFor(() => expect(runStatusMessage()).toBe(message));
  expect(runStatusCode()).toBe(code);
}
