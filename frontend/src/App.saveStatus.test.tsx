// @vitest-environment jsdom
/**
 * App wiring: the stopped screen claims "saved" only when this Run saved
 * everything. A reported TRANSCRIPT_WRITE_FAILED / AUDIO_WRITE_FAILED keeps the
 * footer's failure wording (`steps.saveFailed`, de: "Nicht vollständig
 * gespeichert") after the status line is dismissed, and a new Run starts clean.
 */

import "@testing-library/jest-dom/vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  latestCoordinator,
  latestEngine,
  reachReady,
  runDiarizationMock,
  setUpAppHarness,
  startRecording,
  stopRecording,
  tearDownAppHarness,
} from "./App.problems.harness";

vi.mock("./engine/engine", () => import("./App.problems.fakes.harness"));
vi.mock("./audio/liveCapture", () => import("./App.problems.fakes.harness"));
vi.mock("./session/recordingCoordinator", () => import("./App.problems.fakes.harness"));
vi.mock("./storage/sessionStore", () => import("./App.problems.fakes.harness"));
vi.mock("./storage/recovery", () => import("./App.problems.fakes.harness"));
vi.mock("./runtime/wakeLock", () => import("./App.problems.fakes.harness"));
vi.mock("./output/fileSink", () => import("./App.problems.fakes.harness"));
vi.mock("./audio/recorder", () => import("./App.problems.fakes.harness"));
vi.mock("./session/postHocRun", () => import("./App.problems.fakes.harness"));
vi.mock("./session/diarizationRun", () => import("./App.problems.fakes.harness"));
vi.mock("./input/audioFileSource", () => import("./App.problems.fakes.harness"));
vi.mock("./output/writeSpeakerTranscripts", () => import("./App.problems.fakes.harness"));

beforeEach(setUpAppHarness);
afterEach(tearDownAppHarness);

const SAVE_FAILED = "Nicht vollständig gespeichert";
const SAVED_CLAIM = /Gespeichert in|Transkript gespeichert|Im Browser gespeichert/;

function footerText(): string {
  return document.querySelector("footer")?.textContent ?? "";
}

/** One recorded Run whose coordinator reports a failed write before the stop. */
async function recordRunWithWriteFailure(what: "audio" | "transcript") {
  await startRecording();
  act(() => latestEngine().emitSegment({ text: "Hallo Welt", startMs: 0, endMs: 900 }));
  act(() => {
    latestCoordinator().deps.onPersistenceFailure?.({ what, error: new Error("disk gone") });
  });
  await stopRecording();
}

describe("stopped footer after a write failure", () => {
  it.each<"audio" | "transcript">(["transcript", "audio"])(
    "a write failure (%s) replaces the saved claim, also after the status line is dismissed",
    async (what) => {
      await reachReady();
      await recordRunWithWriteFailure(what);

      await waitFor(() => expect(footerText()).toContain(SAVE_FAILED));
      expect(footerText()).not.toMatch(SAVED_CLAIM);

      fireEvent.click(screen.getByRole("button", { name: "Meldung schliessen" }));
      await waitFor(() => expect(document.querySelector(".run-status")).toBeNull());
      expect(footerText()).toContain(SAVE_FAILED);
      expect(footerText()).not.toMatch(SAVED_CLAIM);
    },
  );

  it("a new Run clears the failure: its clean stop shows the saved footer again", async () => {
    await reachReady();
    await recordRunWithWriteFailure("transcript");
    await waitFor(() => expect(footerText()).toContain(SAVE_FAILED));

    await startRecording();
    await stopRecording();

    await waitFor(() => expect(footerText()).toContain("Fertig — Transkript gespeichert✓"));
    expect(footerText()).not.toContain(SAVE_FAILED);
  });

  it("a skipped speaker pass does not claim the transcript was fully saved", async () => {
    await reachReady();
    await recordRunWithWriteFailure("transcript");
    runDiarizationMock.mockResolvedValueOnce({
      aligned: [],
      timeline: [],
      diarized: false,
      error: new Error("embedder session died"),
    });

    fireEvent.click(await waitFor(() => screen.getByRole("button", { name: "Sprecher erkennen" })));

    const notice = await screen.findByText(/Sprecher-Erkennung nicht möglich/);
    expect(notice).toHaveTextContent("embedder session died");
    expect(notice).not.toHaveTextContent("das Transkript ist vollständig gespeichert");
  });
});
