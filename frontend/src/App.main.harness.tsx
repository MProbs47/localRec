import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { act } from "react";
import { expect, vi } from "vitest";
import App, { type AppProps } from "./App";
import {
  Engine,
  LiveCapture,
  listActiveSessions,
  RecordingCoordinator,
  SessionStore,
} from "./App.fakes.harness";
import { createFileSink, deleteFallbackArtifacts } from "./output/fileSink";
import { TranscriptStore } from "./output/transcriptStore";
import { writeSpeakerTranscripts } from "./output/writeSpeakerTranscripts";
import type { Clock } from "./runtime/clock";
import { runDiarization } from "./session/diarizationRun";
import { postHocRun } from "./session/postHocRun";
import { recoverSession } from "./storage/recovery";

export function latestEngine() {
  return Engine.instances[Engine.instances.length - 1];
}
export function latestLiveCapture() {
  return LiveCapture.instances[LiveCapture.instances.length - 1];
}
export function latestCoordinator() {
  return RecordingCoordinator.instances[RecordingCoordinator.instances.length - 1];
}
export function latestSessionStore() {
  return SessionStore.instances[SessionStore.instances.length - 1];
}
export function latestTranscriptStore(): TranscriptStore {
  const instances = (TranscriptStore as unknown as { instances: TranscriptStore[] }).instances;
  return instances[instances.length - 1];
}

export const listActiveSessionsMock = vi.mocked(listActiveSessions);
export const recoverSessionMock = vi.mocked(recoverSession);
export const postHocRunMock = vi.mocked(postHocRun);
export const runDiarizationMock = vi.mocked(runDiarization);
export const writeSpeakerTranscriptsMock = vi.mocked(writeSpeakerTranscripts);
export const deleteFallbackArtifactsMock = vi.mocked(deleteFallbackArtifacts);
export const createFileSinkMock = vi.mocked(createFileSink);

export function fakeStream(id = "stream"): MediaStream {
  return { id, getTracks: () => [] } as unknown as MediaStream;
}

/** jsdom has no `matchMedia`; "reduced motion on" keeps `DemoLoop`'s typewriter interval from ticking outside `act()`. */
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

// `setInterval` must NOT be stubbed globally (RTL's `waitFor` polls with it); `silentClock` below covers it.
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

/** `<main data-state>`: the reliable hook for App's screen state; the virtualized lists render no row text under jsdom. */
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

export const silentClock: Clock = {
  now: () => 0,
  setInterval: () => 0,
  clearInterval: () => {},
};

export function renderApp(props: Partial<AppProps> = {}) {
  return render(<App clock={silentClock} {...props} />);
}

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
