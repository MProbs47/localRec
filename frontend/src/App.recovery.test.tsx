// @vitest-environment jsdom
/** Plan 009b, U6 (ticket 8): an offer arriving during a running session is discarded, and the
 * one-shot latch fires exactly once; measured here, not derived. The arrival guard is the mount
 * scan's `.then()` check of `phase !== 'idle'`. */

import "@testing-library/jest-dom/vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionStore } from "./App.recovery.fakes.harness";
import {
  candidate,
  deferred,
  deviceState,
  findCrashCandidatesMock,
  flush,
  latestEngine,
  reachReady,
  renderApp,
  setUpAppHarness,
  startRecording,
  stopRecording,
  tearDownAppHarness,
} from "./App.recovery.harness";
import { recoverSession } from "./storage/recovery";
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

// Positive control: without it the negative assertions below could pass because the recovery
// screen never renders at all.

describe("positive control", () => {
  it("a candidate that resolves while still idle, before any start, DOES show the recovery screen", async () => {
    const lookup = deferred<SessionRecord[]>();
    findCrashCandidatesMock.mockReturnValueOnce(lookup.promise);

    renderApp();
    await flush();
    expect(deviceState()).toBe("idle"); // still idle — model not even loading yet

    await act(async () => {
      lookup.resolve([candidate]);
      await Promise.resolve();
    });

    await waitFor(() => expect(deviceState()).toBe("recovery"));
  });
});

// The arrival guard: an offer arriving mid-recording is discarded, not deferred.

describe("arrival guard", () => {
  it("an offer that resolves during a running recording is discarded, not shown once the recording stops", async () => {
    const lookup = deferred<SessionRecord[]>();
    findCrashCandidatesMock.mockReturnValueOnce(lookup.promise);

    await reachReady();
    await startRecording();

    // The lookup settles WHILE `phase === 'recording'` — the arrival guard
    // (`controller.getSnapshot().phase !== 'idle'`) must drop this candidate.
    await act(async () => {
      lookup.resolve([candidate]);
      await Promise.resolve();
    });
    expect(deviceState()).toBe("recording"); // not 'recovery' — nothing surfaced

    // Stopping must NOT show the recovery screen either: a merely deferred offer would appear here.
    await stopRecording();
    await flush();
    expect(deviceState()).toBe("stopped");
  });
});

// Ticket 82: a failed resolution is reported, and the offer is back so a second click can retry.

const recoverSessionMock = vi.mocked(recoverSession);

function runStatusCode(): string | null {
  return document.querySelector(".run-status__code")?.textContent ?? null;
}

function runStatusMessage(): string {
  return document.querySelector(".run-status__message")?.textContent ?? "";
}

async function reachRecoveryOffer() {
  findCrashCandidatesMock.mockResolvedValueOnce([candidate]);
  renderApp();
  await waitFor(() => expect(deviceState()).toBe("recovery"));
}

async function expectFailureReportedAndOfferBack(rawError: string) {
  await waitFor(() => expect(runStatusCode()).toBe("RECOVERY_FAILED"));
  expect(runStatusMessage()).toContain(rawError);
  expect(deviceState()).toBe("recovery");
  expect(screen.getByRole("button", { name: "Fortsetzen" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Verwerfen" })).toBeInTheDocument();
}

describe("failed recovery resolution", () => {
  it('a failing "Fortsetzen" reports RECOVERY_FAILED and the offer is on screen again', async () => {
    await reachRecoveryOffer();
    recoverSessionMock.mockRejectedValueOnce(new Error("indexeddb read failed"));

    fireEvent.click(screen.getByRole("button", { name: "Fortsetzen" }));

    await expectFailureReportedAndOfferBack("indexeddb read failed");
  });

  it('a second "Fortsetzen" after a failure adopts the recovered transcript', async () => {
    await reachRecoveryOffer();
    act(() => latestEngine().setStatus("ready", { progress: 1 }));
    recoverSessionMock.mockRejectedValueOnce(new Error("indexeddb read failed"));
    fireEvent.click(screen.getByRole("button", { name: "Fortsetzen" }));
    await expectFailureReportedAndOfferBack("indexeddb read failed");

    recoverSessionMock.mockResolvedValueOnce({
      recovered: true,
      session: { ...candidate, status: "closed", heartbeatAt: 6_000 },
      segments: [
        { sessionId: candidate.id, seq: 0, text: "Wiederhergestellt", startMs: 0, endMs: 900 },
      ],
    });
    fireEvent.click(screen.getByRole("button", { name: "Fortsetzen" }));

    // "stopped" is reached only through the adopted transcript (the transcript list is virtualized
    // and renders no rows in jsdom, so its text cannot be read here).
    await waitFor(() => expect(deviceState()).toBe("stopped"));
  });

  it('a failing "Verwerfen" reports RECOVERY_FAILED and the offer is on screen again', async () => {
    await reachRecoveryOffer();
    const store = SessionStore.instances[SessionStore.instances.length - 1];
    store.closeSession.mockRejectedValueOnce(new Error("indexeddb write failed"));

    fireEvent.click(screen.getByRole("button", { name: "Verwerfen" }));

    await expectFailureReportedAndOfferBack("indexeddb write failed");
  });
});
