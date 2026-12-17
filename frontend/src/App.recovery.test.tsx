// @vitest-environment jsdom
/** Plan 009b, U6 (ticket 8): an offer arriving during a running session is discarded, and the
 * one-shot latch fires exactly once; measured here, not derived. The arrival guard is the mount
 * scan's `.then()` check of `phase !== 'idle'`. */

import "@testing-library/jest-dom/vitest";
import { waitFor } from "@testing-library/react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  candidate,
  deferred,
  deviceState,
  findCrashCandidatesMock,
  flush,
  reachReady,
  renderApp,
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
