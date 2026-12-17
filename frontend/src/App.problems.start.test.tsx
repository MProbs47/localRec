// @vitest-environment jsdom
/** App wiring: the unified error channel, start failures and the Online Meeting hint. */

import "@testing-library/jest-dom/vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  deviceState,
  expectRunStatus,
  flush,
  getUserMediaMock,
  latestCoordinator,
  latestEngine,
  latestLiveCapture,
  reachMeetingReady,
  reachReady,
  runDiarizationMock,
  runStatusCode,
  setUpAppHarness,
  startRecording,
  stopRecording,
  tearDownAppHarness,
} from "./App.problems.harness";
import { captureSystemAudio, SystemAudioError } from "./audio/systemAudio";

vi.mock("./engine/engine", () => import("./App.problems.fakes.harness"));
vi.mock("./audio/liveCapture", () => import("./App.problems.fakes.harness"));
vi.mock("./session/recordingCoordinator", () => import("./App.problems.fakes.harness"));
vi.mock("./storage/sessionStore", () => import("./App.problems.fakes.harness"));
vi.mock("./storage/recovery", () => import("./App.problems.fakes.harness"));
vi.mock("./runtime/wakeLock", () => import("./App.problems.fakes.harness"));
vi.mock("./output/fileSink", () => import("./App.problems.fakes.harness"));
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
  const actual = await importOriginal<typeof import("./audio/systemAudio")>();
  return {
    ...actual,
    canCaptureSystemAudio: vi.fn(() => true),
    captureSystemAudio: vi.fn(
      async () => ({ id: "system-stream", getTracks: () => [] }) as unknown as MediaStream,
    ),
  };
});

vi.mock("./audio/recorder", () => import("./App.problems.fakes.harness"));
vi.mock("./session/postHocRun", () => import("./App.problems.fakes.harness"));
vi.mock("./session/diarizationRun", () => import("./App.problems.fakes.harness"));
vi.mock("./input/audioFileSource", () => import("./App.problems.fakes.harness"));
vi.mock("./output/writeSpeakerTranscripts", () => import("./App.problems.fakes.harness"));

beforeEach(setUpAppHarness);
afterEach(tearDownAppHarness);

describe("RECORD_START_FAILED", () => {
  it('a failed coordinator.start() reports on the status line, back on "ready"', async () => {
    await reachReady();
    latestCoordinator().start.mockRejectedValueOnce(new Error("disk permission denied"));

    fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
    await waitFor(() => expect(deviceState()).toBe("ready"));

    await expectRunStatus(
      "Die Aufnahme konnte nicht gestartet werden — es wird nichts aufgezeichnet. Nochmals versuchen.",
      "RECORD_START_FAILED",
    );
  });

  it('a failed liveCapture.start() (the capture graph itself) ALSO reports RECORD_START_FAILED, back on "ready"', async () => {
    // The fourth C-7 site — the record path's own `liveCapture.start` catch,
    // distinct from the coordinator.start() catch above.
    await reachReady();
    latestLiveCapture().start.mockRejectedValueOnce(new Error("capture graph failed to build"));

    fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
    await waitFor(() => expect(deviceState()).toBe("ready"));

    await expectRunStatus(
      "Die Aufnahme konnte nicht gestartet werden — es wird nichts aufgezeichnet. Nochmals versuchen.",
      "RECORD_START_FAILED",
    );
  });
});

describe("MEETING_START_FAILED", () => {
  it("a failed liveCapture.start() during meeting setup reports on the status line", async () => {
    await reachMeetingReady();
    // The fake LiveCapture instance for this session already exists (App
    // constructs it once, on mount) — override its `start` for this attempt.
    latestLiveCapture().start.mockRejectedValueOnce(new Error("boom"));

    fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
    await waitFor(() => expect(deviceState()).toBe("ready"));

    await expectRunStatus(
      "Die Meeting-Aufnahme konnte nicht gestartet werden — es wird nichts aufgezeichnet. Nochmals versuchen.",
      "MEETING_START_FAILED",
    );
  });

  it("a denied microphone during meeting setup ALSO reports MEETING_START_FAILED", async () => {
    await reachMeetingReady();
    getUserMediaMock.mockRejectedValueOnce(new Error("permission denied"));

    fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
    await waitFor(() => expect(deviceState()).toBe("ready"));

    await waitFor(() => expect(runStatusCode()).toBe("MEETING_START_FAILED"));
  });
});

// ---------------------------------------------------------------------------
// DIARIZATION_SKIPPED — the stopped screen's own surface, not RunStatus.
// ---------------------------------------------------------------------------

describe("DIARIZATION_SKIPPED", () => {
  it("shows the raw reason and its code on the stopped screen when the speaker pass errors", async () => {
    await reachReady();
    await startRecording();
    act(() => latestEngine().emitSegment({ text: "Hallo Welt", startMs: 0, endMs: 900 }));
    await stopRecording();

    runDiarizationMock.mockResolvedValueOnce({
      aligned: [],
      timeline: [],
      diarized: false,
      error: new Error("embedder session died"),
    });

    fireEvent.click(await waitFor(() => screen.getByRole("button", { name: "Sprecher erkennen" })));

    expect(await screen.findByText(/Sprecher-Erkennung nicht möglich/)).toHaveTextContent(
      "embedder session died",
    );
    expect(document.querySelector(".annotation-status__code")?.textContent).toBe(
      "DIARIZATION_SKIPPED",
    );
    // DIARIZATION_SKIPPED never displaces/uses the RunStatus line.
    expect(document.querySelector(".run-status")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// ANNOTATION_BUSY — the reentrancy guard `StoppedScreen` already hides its
// own button for (see `annotate()`'s own comment in sessionController.ts).
// Reached here via two synchronous clicks on the SAME still-mounted button,
// both wrapped in one `act()` so React defers its re-render (and the button's
// removal) until after both clicks have fired — the controller publishes
// `annotation.status = 'running'` synchronously on the FIRST click, before
// either fireEvent call returns, making the SECOND click hit the guard for
// real. This is a harness-level route through the existing UI, not a new
// production seam.
// ---------------------------------------------------------------------------

describe("ANNOTATION_BUSY", () => {
  it('a second synchronous "Sprecher erkennen" ("identify speakers") press, before the button disappears, reports on the status line', async () => {
    await reachReady();
    await startRecording();
    act(() => latestEngine().emitSegment({ text: "Hallo Welt", startMs: 0, endMs: 900 }));
    await stopRecording();

    let resolveDiarization!: (result: { aligned: []; timeline: []; diarized: boolean }) => void;
    runDiarizationMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDiarization = resolve as typeof resolveDiarization;
        }),
    );

    const annotateButton = await waitFor(() =>
      screen.getByRole("button", { name: "Sprecher erkennen" }),
    );

    act(() => {
      fireEvent.click(annotateButton);
      fireEvent.click(annotateButton);
    });

    expect(runDiarizationMock).toHaveBeenCalledTimes(1); // the second call never reached runDiarization
    await expectRunStatus(
      "Die Sprechererkennung läuft bereits — ein zweiter Durchgang gleichzeitig ist nicht möglich.",
      "ANNOTATION_BUSY",
    );

    // Let the held pass resolve so nothing leaks into the next test.
    await act(async () => {
      resolveDiarization({ aligned: [], timeline: [], diarized: false });
      await Promise.resolve();
    });
  });
});

// ---------------------------------------------------------------------------
// Online Meeting start outcomes — what the person sees when system audio is
// refused. The Local Recording denial is pinned in App.test.tsx; these are the
// Online Meeting paths that leave the device on «ready» with a hint instead of
// a status line.
// ---------------------------------------------------------------------------

const captureSystemAudioMock = vi.mocked(captureSystemAudio);

const NO_AUDIO_HINT =
  'Kein Systemaudio erhalten — beim Teilen das Häkchen „Audio freigeben" setzen und erneut starten.';
const CAPTURE_FAILED_HINT = "Systemaudio konnte nicht erfasst werden.";

async function pressStartExpectingReady() {
  fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
  await flush();
  expect(deviceState()).toBe("ready");
}

describe("Online Meeting start: system audio is refused", () => {
  it.each([
    {
      cause: "a share without an audio track",
      error: new SystemAudioError("no-audio-track"),
      shown: NO_AUDIO_HINT,
    },
    {
      cause: "a failed system-audio capture",
      error: new SystemAudioError("failed"),
      shown: CAPTURE_FAILED_HINT,
    },
    {
      cause: "an error that is not a SystemAudioError",
      error: new Error("picker exploded"),
      shown: CAPTURE_FAILED_HINT,
    },
    { cause: "a cancelled share picker", error: new SystemAudioError("aborted"), shown: null },
  ])(
    "$cause leaves the device on ready, asks for no microphone and shows only the matching hint",
    async ({ error, shown }) => {
      await reachMeetingReady();
      captureSystemAudioMock.mockRejectedValueOnce(error);

      await pressStartExpectingReady();

      for (const hint of [NO_AUDIO_HINT, CAPTURE_FAILED_HINT]) {
        if (hint === shown) expect(screen.getByText(hint)).toBeInTheDocument();
        else expect(screen.queryByText(hint)).toBeNull();
      }
      expect(getUserMediaMock).not.toHaveBeenCalled();
      expect(latestLiveCapture().start).not.toHaveBeenCalled();
      expect(runStatusCode()).toBeNull();
    },
  );
});

describe("Online Meeting start: how long the hint lives", () => {
  it("a cancelled retry clears the hint left by the earlier failed attempt", async () => {
    await reachMeetingReady();
    captureSystemAudioMock.mockRejectedValueOnce(new SystemAudioError("no-audio-track"));
    await pressStartExpectingReady();
    expect(screen.getByText(NO_AUDIO_HINT)).toBeInTheDocument();

    captureSystemAudioMock.mockRejectedValueOnce(new SystemAudioError("aborted"));
    await pressStartExpectingReady();

    expect(screen.queryByText(NO_AUDIO_HINT)).toBeNull();
  });

  it("a successful retry clears the hint and records", async () => {
    await reachMeetingReady();
    captureSystemAudioMock.mockRejectedValueOnce(new SystemAudioError("no-audio-track"));
    await pressStartExpectingReady();
    expect(screen.getByText(NO_AUDIO_HINT)).toBeInTheDocument();

    await startRecording();

    expect(screen.queryByText(NO_AUDIO_HINT)).toBeNull();
  });

  it("switching the input mode drops a stale hint", async () => {
    await reachMeetingReady();
    captureSystemAudioMock.mockRejectedValueOnce(new SystemAudioError("no-audio-track"));
    await pressStartExpectingReady();

    fireEvent.click(screen.getByRole("radio", { name: "Lokale Aufnahme" }));
    fireEvent.click(screen.getByRole("radio", { name: "Online Meeting" }));

    expect(screen.queryByText(NO_AUDIO_HINT)).toBeNull();
  });
});

describe("Online Meeting start: microphone refused after the share was granted", () => {
  it("shows the same dedicated mic-denied screen as Local Recording, plus the status-line code", async () => {
    await reachMeetingReady();
    getUserMediaMock.mockRejectedValueOnce(new Error("permission denied"));

    fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
    await flush();

    expect(deviceState()).toBe("ready");
    expect(screen.getByText("Mikrofon-Zugriff abgelehnt.")).toBeInTheDocument();
    expect(runStatusCode()).toBe("MEETING_START_FAILED");
  });

  it("switching the input mode drops the mic-denied screen", async () => {
    await reachMeetingReady();
    getUserMediaMock.mockRejectedValueOnce(new Error("permission denied"));
    fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
    await flush();
    expect(screen.getByText("Mikrofon-Zugriff abgelehnt.")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("radio", { name: "Lokale Aufnahme" }));

    expect(screen.queryByText("Mikrofon-Zugriff abgelehnt.")).toBeNull();
  });
});
