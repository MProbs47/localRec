// @vitest-environment jsdom
/** Plan 009b, U6 (ticket 8): the one-shot latch (`recoveryConsumedRef`) is set at the first
 * `start()`/`importAudio()` dispatch, regardless of outcome, and never unset. */

import "@testing-library/jest-dom/vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  candidate,
  deferred,
  deviceState,
  findCrashCandidatesMock,
  flush,
  getUserMediaMock,
  reachReady,
  setUpAppHarness,
  startRecording,
  stopRecording,
  tearDownAppHarness,
} from "./App.recovery.harness";
import type { SessionRecord } from "./storage/sessionStore";

vi.mock("./engine/engine", () => import("./App.recovery.fakes.harness"));
vi.mock("./audio/liveCapture", () => import("./App.recovery.fakes.harness"));
vi.mock("./session/recordingCoordinator", () => import("./App.recovery.fakes.harness"));
vi.mock("./storage/sessionStore", () => import("./App.recovery.fakes.harness"));
vi.mock("./storage/recovery", () => import("./App.recovery.fakes.harness"));
vi.mock("./runtime/wakeLock", () => import("./App.recovery.fakes.harness"));
vi.mock("./output/fileSink", () => import("./App.recovery.fakes.harness"));
vi.mock("./audio/systemAudio", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./audio/systemAudio")>();
  return {
    ...actual,
    canCaptureSystemAudio: vi.fn(() => true),
  };
});

beforeEach(setUpAppHarness);
afterEach(tearDownAppHarness);

// The latch fires at DISPATCH, so it also refuses an offer after a start that never became a
// recording ('mic-denied'); the arrival guard would not catch it (phase is back at 'idle').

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

// The latch is one-way: an offer resolved after a full start-to-stop cycle following the
// mic-denied refusal is still refused.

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

    await startRecording();
    await stopRecording();

    await act(async () => {
      lookup.resolve([candidate]);
      await Promise.resolve();
    });
    await flush();

    expect(deviceState()).toBe("stopped"); // never 'recovery' — the latch never unlatches
  });
});
