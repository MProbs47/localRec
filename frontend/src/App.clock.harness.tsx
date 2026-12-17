import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { act } from "react";
import { expect, vi } from "vitest";
import App, { type AppProps } from "./App";
import { Engine } from "./engine/engine";
import type { Clock } from "./runtime/clock";
import { runDiarization } from "./session/diarizationRun";

export interface FakeEngineInstance {
  load: ReturnType<typeof vi.fn>;
  setStatus: (status: string, patch?: { progress?: number; error?: string | null }) => void;
  emitSegment: (message: { text: string; startMs: number; endMs: number }) => void;
}

export function latestEngine(): FakeEngineInstance {
  const instances = (Engine as unknown as { instances: FakeEngineInstance[] }).instances;
  return instances[instances.length - 1];
}

export const runDiarizationMock = vi.mocked(runDiarization);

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

/**
 * A fully controllable `Clock`: `now()` only changes when the test calls
 * `advanceBy`, and `setInterval` never schedules a real timer — it just
 * remembers the handler so the test can invoke it deliberately via
 * `advanceBy`. No `vi.useFakeTimers()` (see `runtime/clock.ts`). One clock instance supports exactly one live interval at a
 * time, which is all any single effect ever registers.
 */
export interface FakeClock extends Clock {
  advanceBy(ms: number): void;
}

export function createFakeClock(): FakeClock {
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
export async function reachReady(clock: Clock) {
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
