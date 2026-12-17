// @vitest-environment jsdom
/** App wiring: the App state machine (U9), speaker pass to permission-denied. */

import "@testing-library/jest-dom/vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  deviceState,
  findCrashCandidatesMock,
  flush,
  getUserMediaMock,
  latestCoordinator,
  latestEngine,
  latestLiveCapture,
  reachReady,
  recoverSessionMock,
  renderApp,
  runDiarizationMock,
  setUpAppHarness,
  tearDownAppHarness,
} from "./App.main.harness";
import type { DiarizationRunResult } from "./session/diarizationRun";
import type { SessionRecord } from "./storage/sessionStore";

vi.mock("./engine/engine", () => import("./App.main.fakes.harness"));
vi.mock("./audio/liveCapture", () => import("./App.main.fakes.harness"));
vi.mock("./session/recordingCoordinator", () => import("./App.main.fakes.harness"));
vi.mock("./storage/sessionStore", () => import("./App.main.fakes.harness"));
vi.mock("./storage/recovery", () => import("./App.main.fakes.harness"));
vi.mock("./runtime/wakeLock", () => import("./App.main.fakes.harness"));
vi.mock("./output/fileSink", () => import("./App.main.fakes.harness"));
// Wraps the REAL TranscriptStore so the wipe test can reach the instance App holds.
vi.mock("./output/transcriptStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./output/transcriptStore")>();
  class TranscriptStore extends actual.TranscriptStore {
    static instances: TranscriptStore[] = [];
    constructor() {
      super();
      TranscriptStore.instances.push(this);
    }
  }
  return { ...actual, TranscriptStore };
});

vi.mock("./audio/systemAudio", async (importOriginal) => {
  // Keep the REAL `SystemAudioError`: App does `instanceof` checks on it.
  const actual = await importOriginal<typeof import("./audio/systemAudio")>();
  return {
    ...actual,
    canCaptureSystemAudio: vi.fn(() => true),
    captureSystemAudio: vi.fn(async () => ({ id: "system-stream" }) as unknown as MediaStream),
  };
});

vi.mock("./audio/recorder", () => import("./App.main.fakes.harness"));
vi.mock("./session/postHocRun", () => import("./App.main.fakes.harness"));
vi.mock("./session/diarizationRun", () => import("./App.main.fakes.harness"));
vi.mock("./input/audioFileSource", () => import("./App.main.fakes.harness"));
vi.mock("./output/writeSpeakerTranscripts", () => import("./App.main.fakes.harness"));

beforeEach(setUpAppHarness);
afterEach(tearDownAppHarness);

describe("App state machine (U9)", () => {
  /** The lock's VISIBLE half: one ORT session cannot serve two speaker passes, so the control
   * disappears while a pass runs. */
  describe("a running speaker pass takes its own button away", () => {
    it("hides the control while the pass runs and offers it again afterwards", async () => {
      await reachReady();

      fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
      await waitFor(() => expect(deviceState()).toBe("recording"));
      act(() => latestEngine().emitSegment({ text: "Hallo Welt", startMs: 0, endMs: 900 }));
      fireEvent.click(screen.getByRole("button", { name: "Aufnahme stoppen" }));
      await waitFor(() => expect(deviceState()).toBe("stopped"));

      let resolveDiarization!: (result: DiarizationRunResult) => void;
      runDiarizationMock.mockImplementationOnce(
        () =>
          new Promise<DiarizationRunResult>((resolve) => {
            resolveDiarization = resolve;
          }),
      );

      const annotate = await waitFor(() =>
        screen.getByRole("button", { name: "Sprecher erkennen" }),
      );
      fireEvent.click(annotate);
      await waitFor(() => expect(runDiarizationMock).toHaveBeenCalledTimes(1));

      // The control is gone while the pass runs: the lock is visible, not just enforced.
      expect(annotate).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Sprecher erkennen" })).toBeNull();

      await act(async () => {
        resolveDiarization({ aligned: [], timeline: [], diarized: false });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(
        await screen.findByRole("button", { name: "Sprecher-Erkennung erneut versuchen" }),
      ).toBeInTheDocument();
      expect(runDiarizationMock).toHaveBeenCalledTimes(1);
    });
  });
});

describe("App state machine (U9)", () => {
  describe("recovery resolution", () => {
    const candidate: SessionRecord = {
      id: "sess-crash-1",
      status: "active",
      heartbeatAt: 5_000,
      lastSegmentSeq: 0,
      createdAt: 1_000,
    };

    it('"Fortsetzen" ("Resume") recovers the session and lands on stopped once the model is ready', async () => {
      findCrashCandidatesMock.mockResolvedValueOnce([candidate]);
      recoverSessionMock.mockResolvedValueOnce({
        recovered: true,
        session: { ...candidate, status: "closed", heartbeatAt: 6_000 },
        segments: [
          { sessionId: candidate.id, seq: 0, text: "Wiederhergestellt", startMs: 0, endMs: 900 },
        ],
      });

      renderApp();
      await waitFor(() => expect(deviceState()).toBe("recovery"));

      act(() => latestEngine().setStatus("ready", { progress: 1 }));

      fireEvent.click(screen.getByRole("button", { name: "Fortsetzen" }));

      await waitFor(() => expect(recoverSessionMock).toHaveBeenCalledTimes(1));
      expect(recoverSessionMock).toHaveBeenCalledWith(
        expect.anything(),
        candidate.id,
        expect.any(Number),
      );
      await waitFor(() => expect(deviceState()).toBe("stopped"));
    });

    it('"Verwerfen" ("Discard") discards the crash candidate and lands back at the pre-model landing', async () => {
      findCrashCandidatesMock.mockResolvedValueOnce([candidate]);

      renderApp();
      await waitFor(() => expect(deviceState()).toBe("recovery"));

      fireEvent.click(screen.getByRole("button", { name: "Verwerfen" }));

      await waitFor(() => expect(deviceState()).toBe("idle"));
      expect(recoverSessionMock).not.toHaveBeenCalled();
    });
  });
});

describe("App state machine (U9)", () => {
  describe("permission-denied", () => {
    it("a getUserMedia rejection is caught, shows the mic-denied screen, and leaves nothing half-open", async () => {
      await reachReady();
      const liveCapture = latestLiveCapture();
      const coordinator = latestCoordinator();
      getUserMediaMock.mockRejectedValueOnce(
        Object.assign(new Error("Permission denied"), { name: "NotAllowedError" }),
      );

      // A denied mic is handled by `startRecording`'s try/catch; no unhandled rejection may escape.
      fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
      await waitFor(() => expect(getUserMediaMock).toHaveBeenCalledTimes(1));
      await flush();

      expect(liveCapture.start).not.toHaveBeenCalled();
      expect(coordinator.start).not.toHaveBeenCalled();
      expect(deviceState()).toBe("ready");
      expect(screen.getByText("Mikrofon-Zugriff abgelehnt.")).toBeInTheDocument();
    });

    it('the in-place "Erneut versuchen" ("Try again") retry re-requests the mic and records once granted — no reload', async () => {
      await reachReady();
      getUserMediaMock.mockRejectedValueOnce(
        Object.assign(new Error("Permission denied"), { name: "NotAllowedError" }),
      );

      fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
      await waitFor(() =>
        expect(screen.getByText("Mikrofon-Zugriff abgelehnt.")).toBeInTheDocument(),
      );

      fireEvent.click(screen.getByRole("button", { name: "Erneut versuchen" }));
      await waitFor(() => expect(deviceState()).toBe("recording"));

      expect(latestLiveCapture().start).toHaveBeenCalledTimes(1);
      expect(latestCoordinator().start).toHaveBeenCalledTimes(1);
      expect(getUserMediaMock).toHaveBeenCalledTimes(2); // denied once, then granted
      expect(screen.queryByText("Mikrofon-Zugriff abgelehnt.")).toBeNull();
    });
  });
});

describe("App state machine (U9)", () => {
  describe("regression lock: resetAnnotationState (U6)", () => {
    it("runs two consecutive start->stop cycles without throwing (no self-recursion stack overflow)", async () => {
      await reachReady();

      for (let i = 0; i < 2; i += 1) {
        fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
        await waitFor(() => expect(deviceState()).toBe("recording"));
        fireEvent.click(screen.getByRole("button", { name: "Aufnahme stoppen" }));
        await waitFor(() => expect(deviceState()).toBe("stopped"));
        // `stopRecording` flips `stopped` before the `runExclusive` guard clears, so wait for the start
        // button (gated by the same `busy`) or the next start click can silently no-op.
        await waitFor(() =>
          expect(screen.getByRole("button", { name: "Aufnahme starten" })).not.toBeDisabled(),
        );
      }

      // Completing both cycles is the lock: the pre-U6 self-recursion threw a `RangeError`.
      expect(deviceState()).toBe("stopped");
    });
  });
});
