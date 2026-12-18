import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { act } from "react";
import { expect, vi } from "vitest";
import App, { type AppProps } from "./App";
import { findCrashCandidates } from "./App.recovery.fakes.harness";
import { Engine } from "./engine/engine";
import type { Clock } from "./runtime/clock";
import type { SessionRecord } from "./storage/sessionStore";

export interface FakeEngineInstance {
  load: ReturnType<typeof vi.fn>;
  setStatus: (status: string, patch?: { progress?: number; error?: string | null }) => void;
}

export function latestEngine(): FakeEngineInstance {
  const instances = (Engine as unknown as { instances: FakeEngineInstance[] }).instances;
  return instances[instances.length - 1];
}

export const findCrashCandidatesMock = vi.mocked(findCrashCandidates);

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

export async function reachReady() {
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

export async function startRecording() {
  fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
  await waitFor(() => expect(deviceState()).toBe("recording"));
}

export async function stopRecording() {
  fireEvent.click(screen.getByRole("button", { name: "Aufnahme stoppen" }));
  await waitFor(() => expect(deviceState()).toBe("stopped"));
}

/** A hand-controlled promise: the test decides exactly when it settles,
 * instead of `findCrashCandidates` resolving during mount like every other
 * test in this suite lets it. */
export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

export const candidate: SessionRecord = {
  id: "sess-crash-1",
  status: "active",
  heartbeatAt: 5_000,
  lastSegmentSeq: 0,
  createdAt: 1_000,
};
