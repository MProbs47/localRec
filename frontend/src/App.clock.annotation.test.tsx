// @vitest-environment jsdom
/** App wiring: the import and annotation clocks (U1).
 *
 * No `vi.useFakeTimers()` (see `runtime/clock.ts`). A new clock instance
 * re-runs these effects, and each resets its value to `0` (the recording
 * clock resumes instead; see `App.clock.test.tsx`). */

import "@testing-library/jest-dom/vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App";
import {
  createFakeClock,
  deviceState,
  flush,
  latestEngine,
  reachReady,
  runDiarizationMock,
  setUpAppHarness,
  tearDownAppHarness,
} from "./App.clock.harness";
import type { DiarizationRunResult } from "./session/diarizationRun";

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
