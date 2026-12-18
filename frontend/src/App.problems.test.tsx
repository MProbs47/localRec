// @vitest-environment jsdom
/** App wiring: the unified error channel, fatal problems to UNEXPECTED_ERROR. */

import "@testing-library/jest-dom/vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  deviceState,
  expectRunStatus,
  findCrashCandidatesMock,
  flush,
  latestCoordinator,
  latestEngine,
  latestLiveCapture,
  postHocRunMock,
  reachMeetingReady,
  reachReady,
  renderApp,
  runStatusCode,
  setUpAppHarness,
  startRecording,
  stopRecording,
  tearDownAppHarness,
} from "./App.problems.harness";
import { AudioDecodeError } from "./audio/audioDecode";
import type { Problem } from "./diagnostics/problem";
import { reportPassGaps } from "./session/sessionController";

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

describe("MODEL_LOAD_FAILED", () => {
  it("shows the model-load headline, the engine error as detail, and the code", async () => {
    renderApp();
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Modell laden" }));
    act(() => latestEngine().setStatus("failed", { error: "network down" }));

    await waitFor(() => expect(deviceState()).toBe("error"));
    expect(document.querySelector(".first-run__message")?.textContent).toBe(
      "Modell konnte nicht geladen werden.",
    );
    expect(document.querySelector(".first-run__error-detail")?.textContent).toBe("network down");
    expect(document.querySelector(".first-run__error-code")?.textContent).toBe("MODEL_LOAD_FAILED");
  });
});

describe("IMPORT_FAILED", () => {
  it("an uncoded import failure shows the import headline, the raw message, and the code", async () => {
    await reachReady();
    fireEvent.click(screen.getByRole("radio", { name: "Datei laden" }));
    postHocRunMock.mockRejectedValueOnce(new Error("irgendein Absturz"));

    fireEvent.click(screen.getByRole("button", { name: "Datei wählen" }));

    await waitFor(() => expect(deviceState()).toBe("error"));
    expect(document.querySelector(".first-run__message")?.textContent).toBe(
      "Verarbeitung fehlgeschlagen.",
    );
    expect(document.querySelector(".first-run__error-detail")?.textContent).toBe(
      "irgendein Absturz",
    );
    expect(document.querySelector(".first-run__error-code")?.textContent).toBe("IMPORT_FAILED");
  });
});

describe("AUDIO_EMPTY_FILE / AUDIO_DECODE_REJECTED / AUDIO_NO_AUDIO_TRACK", () => {
  it.each([
    ["AUDIO_EMPTY_FILE", "Die ausgewählte Datei enthält kein Audio."] as const,
    [
      "AUDIO_DECODE_REJECTED",
      "Diese Datei konnte nicht geöffnet werden, oder ihr Audio-Codec lässt sich in diesem Browser nicht dekodieren.",
    ] as const,
    ["AUDIO_NO_AUDIO_TRACK", "Diese Datei enthält keine Audiospur, die sich lesen lässt."] as const,
  ])(
    "%s: shows the code, the localized one-liner, and a copy button carrying the diagnostics report",
    async (code, expectedMessage) => {
      await reachReady();
      fireEvent.click(screen.getByRole("radio", { name: "Datei laden" }));
      postHocRunMock.mockRejectedValueOnce(
        new AudioDecodeError(code, "technical message", {
          details: "localRec audio decode report\ncodecs: aac-lc=no",
        }),
      );

      fireEvent.click(screen.getByRole("button", { name: "Datei wählen" }));

      await waitFor(() => expect(deviceState()).toBe("error"));
      expect(document.querySelector(".first-run__error-code")?.textContent).toBe(code);
      expect(document.querySelector(".first-run__error-detail")?.textContent).toBe(expectedMessage);

      const writeText = vi.fn((_text: string) => Promise.resolve());
      Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
      fireEvent.click(screen.getByRole("button", { name: "Copy error details" }));
      const report = writeText.mock.calls[0][0] as string;
      expect(report.startsWith("localRec report")).toBe(true);
      expect(report).toContain(`code: ${code}`);
      expect(report).toContain("detail: localRec audio decode report\ncodecs: aac-lc=no");
    },
  );
});

/**
 * The defensive branch (App.tsx's `processAudioBlob` catch): `AUDIO_RANGE_READ_FAILED`
 * cannot structurally reach this catch (`postHocRun` catches it per-range),
 * but if it ever did, the guard must still land on a VISIBLE, coded failure
 * rather than a blank `ErrorScreen` (`problem === null`) or a stale earlier
 * fatal. Constructing an `AudioDecodeError` with that code through the same
 * import stub the tests above use is cheap — no contortion needed.
 */
describe("the AUDIO_RANGE_READ_FAILED defensive fallback", () => {
  it("reports IMPORT_FAILED (not a blank screen) if that structurally-impossible code ever arrives", async () => {
    await reachReady();
    fireEvent.click(screen.getByRole("radio", { name: "Datei laden" }));
    postHocRunMock.mockRejectedValueOnce(
      new AudioDecodeError("AUDIO_RANGE_READ_FAILED", "range read failed mid-run"),
    );

    fireEvent.click(screen.getByRole("button", { name: "Datei wählen" }));

    await waitFor(() => expect(deviceState()).toBe("error"));
    expect(document.querySelector(".first-run__error-code")?.textContent).toBe("IMPORT_FAILED");
    // `AudioDecodeError`'s own constructor prefixes `message` with the code
    // (`audioDecode.ts`: `super(\`${code}: ${message}\`, ...)`), so that
    // prefix is what `error.message` — and therefore `detail` — carries here.
    expect(document.querySelector(".first-run__error-detail")?.textContent).toBe(
      "AUDIO_RANGE_READ_FAILED: range read failed mid-run",
    );
  });
});

// ---------------------------------------------------------------------------
// Degraded problems — RunStatus, sticky, with the copy affordance.
// ---------------------------------------------------------------------------

describe("RECORDING_UNREADABLE", () => {
  it("shows on the status line with its code once the written recording cannot be read back", async () => {
    await reachReady();
    await startRecording();
    latestCoordinator().readRecordedAudio.mockRejectedValueOnce(new Error("opfs gone"));

    await stopRecording();

    await expectRunStatus(
      "Die aufgezeichnete Datei konnte nicht zurückgelesen werden — Transkript und Ton sind gespeichert, aber die Sprechererkennung ist für diese Aufnahme nicht möglich.",
      "RECORDING_UNREADABLE",
    );
  });
});

describe("TRANSCRIPT_WRITE_FAILED / AUDIO_WRITE_FAILED", () => {
  it("TRANSCRIPT_WRITE_FAILED shows its word-identical copy and code", async () => {
    await reachReady();
    act(() => {
      latestCoordinator().deps.onPersistenceFailure?.({
        what: "transcript",
        error: new Error("disk gone"),
      });
    });
    await expectRunStatus(
      "Achtung: Transkript wird gerade nicht mehr gespeichert.",
      "TRANSCRIPT_WRITE_FAILED",
    );
  });

  it("AUDIO_WRITE_FAILED offers the copy-report affordance — degraded severity", async () => {
    await reachReady();
    act(() => {
      latestCoordinator().deps.onPersistenceFailure?.({
        what: "audio",
        error: new Error("disk gone"),
      });
    });
    await expectRunStatus(
      "Achtung: Audio wird gerade nicht mehr gespeichert.",
      "AUDIO_WRITE_FAILED",
    );

    const writeText = vi.fn((_text: string) => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    fireEvent.click(screen.getByRole("button", { name: "Copy error details" }));
    const report = writeText.mock.calls[0][0] as string;
    expect(report.startsWith("localRec report")).toBe(true);
    expect(report).toContain("code: AUDIO_WRITE_FAILED");
  });
});

// ---------------------------------------------------------------------------
// Notice problems — RunStatus, no copy affordance.
// ---------------------------------------------------------------------------

describe("RANGE_EMPTY / RANGE_FAILED", () => {
  it("reportPassGaps reports empty ranges then failed ranges, in that order, with count/total context", () => {
    const reported: Problem[] = [];
    reportPassGaps({ emptyRanges: 2, failedRanges: 1, rangeCount: 10 }, (p) => reported.push(p));

    expect(reported).toHaveLength(2);
    expect(reported[0]).toEqual({
      code: "RANGE_EMPTY",
      severity: "notice",
      context: { count: 2, total: 10 },
    });
    expect(reported[1]).toEqual({
      code: "RANGE_FAILED",
      severity: "degraded",
      context: { count: 1, total: 10 },
    });
  });

  it("reports nothing when there are no gaps", () => {
    const reported: Problem[] = [];
    reportPassGaps({ emptyRanges: 0, failedRanges: 0, rangeCount: 10 }, (p) => reported.push(p));
    expect(reported).toHaveLength(0);
  });
});

function runStatusMessage(): string {
  return document.querySelector(".run-status__message")?.textContent ?? "";
}

/** The `onMicSilence` / `onSourceEnded` the controller handed to the latest `LiveCapture.start`. */
function lastCaptureStartOptions(): Record<string, (...args: unknown[]) => void> {
  const calls = latestLiveCapture().start.mock.calls;
  return calls[calls.length - 1][0];
}

async function reachMeetingRecording() {
  await reachMeetingReady();
  fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
  await waitFor(() => expect(deviceState()).toBe("recording"));
}

// Ticket: in Local Recording there is no other side, so the copy must not claim one is being recorded.
describe("MIC_SILENT", () => {
  it("the record path reports MIC_SILENT on the status line without mentioning another side", async () => {
    await reachReady();
    await startRecording();

    act(() => lastCaptureStartOptions().onMicSilence());

    await waitFor(() => expect(runStatusCode()).toBe("MIC_SILENT"));
    expect(runStatusMessage()).toContain("Kein Signal vom Mikrofon");
    expect(runStatusMessage()).not.toContain("Gegenseite");
    // Notice severity — no copy-report affordance.
    expect(screen.queryByRole("button", { name: "Copy error details" })).toBeNull();
  });

  it("the meeting path reports MIC_SILENT on the status line too", async () => {
    await reachMeetingRecording();

    act(() => lastCaptureStartOptions().onMicSilence());

    await waitFor(() => expect(runStatusCode()).toBe("MIC_SILENT"));
    expect(runStatusMessage()).toContain("Kein Signal vom Mikrofon");
  });
});

// A track the browser ends mid-recording is reported at once, naming the source; the Recording runs on.
describe("MIC_ENDED / SYSTEM_AUDIO_ENDED", () => {
  it("the microphone ending in Local Recording shows MIC_ENDED, and the recording keeps running", async () => {
    await reachReady();
    await startRecording();

    act(() => lastCaptureStartOptions().onSourceEnded("microphone"));

    await waitFor(() => expect(runStatusCode()).toBe("MIC_ENDED"));
    expect(runStatusMessage()).toContain("Mikrofon");
    expect(deviceState()).toBe("recording");
  });

  it("the system audio ending in an Online Meeting shows SYSTEM_AUDIO_ENDED, and the recording keeps running", async () => {
    await reachMeetingRecording();

    act(() => lastCaptureStartOptions().onSourceEnded("systemAudio"));

    await waitFor(() => expect(runStatusCode()).toBe("SYSTEM_AUDIO_ENDED"));
    expect(runStatusMessage()).toContain("Systemaudio");
    expect(deviceState()).toBe("recording");
  });
});

describe("RECOVERY_SCAN_FAILED", () => {
  it("a failed crash-candidate lookup reports on the status line with the raw error interpolated", async () => {
    findCrashCandidatesMock.mockRejectedValueOnce(new Error("indexeddb kaputt"));
    renderApp();
    await flush();

    await expectRunStatus(
      "Unerwarteter Fehler im Hintergrund: indexeddb kaputt",
      "RECOVERY_SCAN_FAILED",
    );
  });
});

describe("UNEXPECTED_REJECTION", () => {
  it("the unhandledrejection backstop reports on the status line with the raw error interpolated", async () => {
    renderApp();
    await flush();

    act(() => {
      window.dispatchEvent(
        new PromiseRejectionEvent("unhandledrejection", {
          promise: Promise.reject(new Error("kaboom")).catch(() => undefined) as Promise<never>,
          reason: new Error("kaboom"),
        }),
      );
    });

    await expectRunStatus("Unerwarteter Fehler im Hintergrund: kaboom", "UNEXPECTED_REJECTION");
  });
});

describe("UNEXPECTED_ERROR", () => {
  it("a synchronous throw outside the React tree reports on the status line with the raw error interpolated", async () => {
    renderApp();
    await flush();

    act(() => {
      const error = new Error("kaboom sync");
      const event = new ErrorEvent("error", { error, message: error.message });
      window.dispatchEvent(event);
    });

    await expectRunStatus("Unerwarteter Fehler: kaboom sync", "UNEXPECTED_ERROR");
  });
});
