// @vitest-environment jsdom
/** App wiring: the unified error channel, non-Error causes and the Diagnostics Journal. */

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
  reachReady,
  renderApp,
  runStatusCode,
  setUpAppHarness,
  tearDownAppHarness,
} from "./App.problems.harness";
import { createDiagnosticsJournal } from "./diagnostics/journal";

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

describe("background failures with a non-Error cause", () => {
  it("an unhandled rejection with a string reason interpolates the string", async () => {
    renderApp();
    await flush();

    act(() => {
      window.dispatchEvent(
        new PromiseRejectionEvent("unhandledrejection", {
          promise: Promise.resolve() as Promise<never>,
          reason: "plain string reason",
        }),
      );
    });

    await expectRunStatus(
      "Unerwarteter Fehler im Hintergrund: plain string reason",
      "UNEXPECTED_REJECTION",
    );
  });

  it("an error event whose error is not an Error falls back to the event message", async () => {
    renderApp();
    await flush();

    act(() => {
      window.dispatchEvent(new ErrorEvent("error", { error: "not an Error", message: "msg only" }));
    });

    await expectRunStatus("Unerwarteter Fehler: msg only", "UNEXPECTED_ERROR");
  });

  it("a crash-candidate lookup rejected with a string interpolates the string", async () => {
    findCrashCandidatesMock.mockRejectedValueOnce("idb gone");
    renderApp();
    await flush();

    await expectRunStatus("Unerwarteter Fehler im Hintergrund: idb gone", "RECOVERY_SCAN_FAILED");
  });
});

describe("MODEL_LOAD_FAILED without an engine error", () => {
  it("still shows the headline and the code, with the headline repeated as the detail line", async () => {
    renderApp();
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Modell laden" }));
    act(() => latestEngine().setStatus("failed"));

    await waitFor(() => expect(deviceState()).toBe("error"));
    expect(document.querySelector(".first-run__message")?.textContent).toBe(
      "Modell konnte nicht geladen werden.",
    );
    expect(document.querySelector(".first-run__error-detail")?.textContent).toBe(
      "Modell konnte nicht geladen werden.",
    );
    expect(document.querySelector(".first-run__error-code")?.textContent).toBe("MODEL_LOAD_FAILED");
  });
});

describe("Diagnostics Journal: every reported Problem is recorded", () => {
  function stubClipboard() {
    const writeText = vi.fn((_text: string) => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    return writeText;
  }

  it("records a degraded Problem and shows it in the report copied from the status line", async () => {
    const journal = createDiagnosticsJournal({ now: () => 0 });
    await reachReady({ journal });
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

    const writeText = stubClipboard();
    fireEvent.click(screen.getByRole("button", { name: "Copy error details" }));

    const codes = journal.entries().map((entry) => entry.code);
    expect(codes).toContain("PROBLEM_REPORTED");
    const lines = (writeText.mock.calls[0][0] as string).split("\n");
    expect(lines).toContain("--- diagnostics journal ---");
    expect(lines.some((line) => /^\+0ms PROBLEM_REPORTED AUDIO_WRITE_FAILED\b/.test(line))).toBe(
      true,
    );
  });

  it("shows the journal in the report copied from the error screen", async () => {
    const journal = createDiagnosticsJournal({ now: () => 0 });
    renderApp({ journal });
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Modell laden" }));
    act(() => latestEngine().setStatus("failed", { error: "network down" }));
    await waitFor(() => expect(deviceState()).toBe("error"));

    const writeText = stubClipboard();
    fireEvent.click(screen.getByRole("button", { name: "Copy error details" }));

    const lines = (writeText.mock.calls[0][0] as string).split("\n");
    expect(lines).toContain("--- diagnostics journal ---");
    expect(lines.some((line) => /^\+0ms PROBLEM_REPORTED MODEL_LOAD_FAILED\b/.test(line))).toBe(
      true,
    );
  });
});

describe("Diagnostics Journal: the copied report is read at the click", () => {
  function copiedLines(): string[] {
    const writeText = vi.fn((_text: string) => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    fireEvent.click(screen.getByRole("button", { name: "Copy error details" }));
    return (writeText.mock.calls[0][0] as string).split("\n");
  }

  it("carries a Problem the status line dropped and an entry written after the line was drawn", async () => {
    const journal = createDiagnosticsJournal({ now: () => 0 });
    await reachReady({ journal });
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
    act(() => {
      window.dispatchEvent(
        new PromiseRejectionEvent("unhandledrejection", {
          promise: Promise.reject(new Error("kaboom")).catch(() => undefined) as Promise<never>,
          reason: new Error("kaboom"),
        }),
      );
    });
    journal.append("LIVE_WINDOW_SKIPPED", "late");

    const lines = copiedLines();

    expect(runStatusCode()).toBe("AUDIO_WRITE_FAILED");
    expect(lines.some((line) => /^\+0ms PROBLEM_REPORTED AUDIO_WRITE_FAILED\b/.test(line))).toBe(
      true,
    );
    expect(lines).toContain("+0ms PROBLEM_REPORTED UNEXPECTED_REJECTION");
    expect(lines.at(-1)).toBe("+0ms LIVE_WINDOW_SKIPPED late");
  });

  it("carries an entry written after the error screen was drawn", async () => {
    const journal = createDiagnosticsJournal({ now: () => 0 });
    renderApp({ journal });
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Modell laden" }));
    act(() => latestEngine().setStatus("failed", { error: "network down" }));
    await waitFor(() => expect(deviceState()).toBe("error"));
    journal.append("MODEL_PREFETCH_FAILED", "late");

    expect(copiedLines().at(-1)).toBe("+0ms MODEL_PREFETCH_FAILED late");
  });
});
