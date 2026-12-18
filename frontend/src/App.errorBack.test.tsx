// @vitest-environment jsdom
/**
 * App wiring: the error screen's "Zurück" ("back") button after a failed Run.
 * A failed import or a failed post-Meeting transcription must not strand the
 * user on the error screen until a browser reload; a model-load failure keeps
 * its retry and gets no back button.
 */

import "@testing-library/jest-dom/vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  deviceState,
  flush,
  latestEngine,
  postHocRunMock,
  reachMeetingReady,
  reachReady,
  renderApp,
  setUpAppHarness,
  startRecording,
  tearDownAppHarness,
} from "./App.problems.harness";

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

async function leaveErrorScreenViaBack() {
  await waitFor(() => expect(deviceState()).toBe("error"));
  fireEvent.click(screen.getByRole("button", { name: "Zurück" }));
  await waitFor(() => expect(deviceState()).toBe("ready"));
}

describe('the error screen after a failed Run offers "Zurück" ("back")', () => {
  it("a failed import returns to ready, and a new import can run", async () => {
    await reachReady();
    fireEvent.click(screen.getByRole("radio", { name: "Datei laden" }));
    postHocRunMock.mockRejectedValueOnce(new Error("irgendein Absturz"));
    fireEvent.click(screen.getByRole("button", { name: "Datei wählen" }));

    await leaveErrorScreenViaBack();

    fireEvent.click(screen.getByRole("radio", { name: "Datei laden" }));
    fireEvent.click(screen.getByRole("button", { name: "Datei wählen" }));
    await waitFor(() => expect(deviceState()).toBe("stopped"));
  });

  it("a failed transcription after a Meeting returns to ready, and a new recording can start", async () => {
    await reachMeetingReady();
    await startRecording();
    postHocRunMock.mockRejectedValueOnce(new Error("irgendein Absturz"));
    fireEvent.click(screen.getByRole("button", { name: "Aufnahme stoppen" }));

    await leaveErrorScreenViaBack();

    expect(screen.getByRole("radio", { name: "Online Meeting" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Aufnahme starten" })).not.toBeDisabled();
  });
});

describe("the error screen after a model-load failure", () => {
  it('keeps "Erneut versuchen" ("retry") and offers no back button', async () => {
    renderApp();
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Modell laden" }));
    act(() => latestEngine().setStatus("failed", { error: "network down" }));

    await waitFor(() => expect(deviceState()).toBe("error"));
    expect(screen.getByRole("button", { name: "Erneut versuchen" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Zurück" })).not.toBeInTheDocument();
  });
});

describe("the error screen when engine and Run failures meet", () => {
  async function failImportWhileEngineFails(): Promise<void> {
    await reachReady();
    fireEvent.click(screen.getByRole("radio", { name: "Datei laden" }));
    let rejectRun: (reason: Error) => void = () => {};
    postHocRunMock.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        rejectRun = reject;
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Datei wählen" }));
    await flush();
    act(() => latestEngine().setStatus("failed", { error: "network down" }));
    await act(async () => rejectRun(new Error("irgendein Absturz")));
  }

  it("an import failure reported last still offers a retry while the engine is failed", async () => {
    await failImportWhileEngineFails();

    await waitFor(() => expect(deviceState()).toBe("error"));
    expect(screen.getByRole("button", { name: "Erneut versuchen" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Zurück" })).not.toBeInTheDocument();
  });

  it("a retry after a model-load failure also leaves the failed session phase", async () => {
    await failImportWhileEngineFails();
    await waitFor(() => expect(deviceState()).toBe("error"));

    fireEvent.click(screen.getByRole("button", { name: "Erneut versuchen" }));
    act(() => latestEngine().setStatus("ready"));

    await waitFor(() => expect(deviceState()).toBe("ready"));
  });
});
