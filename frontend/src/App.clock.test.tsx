// @vitest-environment jsdom
/** App wiring: the recording clock (U1). No `vi.useFakeTimers()` (`runtime/clock.ts`);
 * a NEW clock instance re-runs the effect: this one resumes, the others reset. */

import "@testing-library/jest-dom/vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App";
import {
  createFakeClock,
  deviceState,
  flush,
  reachReady,
  setUpAppHarness,
  tearDownAppHarness,
} from "./App.clock.harness";

vi.mock("./engine/engine", () => import("./App.clock.fakes.harness"));
vi.mock("./audio/liveCapture", () => import("./App.clock.fakes.harness"));
vi.mock("./session/recordingCoordinator", () => import("./App.clock.fakes.harness"));
vi.mock("./storage/sessionStore", () => import("./App.clock.fakes.harness"));
vi.mock("./storage/recovery", () => import("./App.clock.fakes.harness"));
vi.mock("./runtime/wakeLock", () => import("./App.clock.fakes.harness"));
vi.mock("./output/fileSink", () => import("./App.clock.fakes.harness"));
vi.mock("./audio/recorder", () => import("./App.clock.fakes.harness"));
vi.mock("./session/postHocRun", () => import("./App.clock.fakes.harness"));
vi.mock("./session/diarizationRun", () => import("./App.clock.fakes.harness"));
vi.mock("./input/audioFileSource", () => import("./App.clock.fakes.harness"));
vi.mock("./output/writeSpeakerTranscripts", () => import("./App.clock.fakes.harness"));

beforeEach(setUpAppHarness);
afterEach(tearDownAppHarness);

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
