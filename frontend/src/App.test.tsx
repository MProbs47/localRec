// @vitest-environment jsdom
/** App wiring: import order and the App state machine (U9) lifecycle. */

import "@testing-library/jest-dom/vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  deviceState,
  getUserMediaMock,
  latestCoordinator,
  latestEngine,
  latestLiveCapture,
  postHocRunMock,
  reachReady,
  reachReadyWithoutFolder,
  runDiarizationMock,
  setUpAppHarness,
  tearDownAppHarness,
  writeSpeakerTranscriptsMock,
} from "./App.main.harness";
import type { DiarizationRunResult } from "./session/diarizationRun";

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

// Owner decision 2026-07-27: an import asks WHAT first and WHERE second; locked here and
// not only in `ImportView.test.tsx`.
describe("import: file first, folder second", () => {
  it("parks the picked file until the folder resolves, then runs exactly one import", async () => {
    await reachReadyWithoutFolder();

    fireEvent.click(screen.getByRole("button", { name: "Datei wählen" }));

    // Starting here would need a second picker inside the same gesture, which the browser forbids.
    const chooseLocation = await screen.findByRole("button", { name: "Speicherort wählen" });
    expect(postHocRunMock).not.toHaveBeenCalled();
    expect(screen.getByText(/sitzung\.m4a/)).toBeInTheDocument();

    fireEvent.click(chooseLocation);

    await waitFor(() => expect(postHocRunMock).toHaveBeenCalledTimes(1));
  });

  it("starts immediately on the file click when a folder is already set (second import)", async () => {
    await reachReady(); // this one DOES choose a folder
    fireEvent.click(screen.getByRole("radio", { name: "Datei laden" }));

    fireEvent.click(screen.getByRole("button", { name: "Datei wählen" }));

    await waitFor(() => expect(postHocRunMock).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("button", { name: "Speicherort wählen" })).toBeNull();
  });
});

describe("import: file first, folder second", () => {
  // Review finding #2: the import path used to leave the speaker models to the opportunistic
  // prefetch, which fails in airplane mode. Asserted through the deps `postHocRun` was handed.
  it("loads the speaker models inside `begin`, before the first range can arrive", async () => {
    await reachReady();
    fireEvent.click(screen.getByRole("radio", { name: "Datei laden" }));

    const order: string[] = [];
    latestEngine().diarizer.mockReturnValue({
      initialize: vi.fn(async () => {
        order.push("initialize");
      }),
      beginRangedDiarization: vi.fn(async () => {
        order.push("beginRangedDiarization");
      }),
      segmentAndEmbedRange: vi.fn(async () => {}),
      finishDiarization: vi.fn(async () => []),
    });

    fireEvent.click(screen.getByRole("button", { name: "Datei wählen" }));
    await waitFor(() => expect(postHocRunMock).toHaveBeenCalledTimes(1));

    await postHocRunMock.mock.calls[0][1].diarization!.begin();

    expect(order).toEqual(["initialize", "beginRangedDiarization"]);
  });
});

describe("import: file first, folder second", () => {
  // SD-3 for the import path: a dead embedder used to reject the whole pass and show the
  // import-failed screen for an already written transcript.
  it("keeps a finished transcript when only the speaker half failed, and says why", async () => {
    await reachReady();
    fireEvent.click(screen.getByRole("radio", { name: "Datei laden" }));

    postHocRunMock.mockResolvedValueOnce({
      rangeCount: 3,
      timeline: null,
      emptyRanges: 0,
      failedRanges: 0,
      diarizationError: new Error("embedder session died"),
    });

    fireEvent.click(screen.getByRole("button", { name: "Datei wählen" }));

    await waitFor(() => expect(deviceState()).toBe("stopped"));
    expect(await screen.findByText(/Sprecher-Erkennung nicht möglich/)).toHaveTextContent(
      "embedder session died",
    );
    expect(writeSpeakerTranscriptsMock).not.toHaveBeenCalled();
  });
});

/** Holds the next diarization pass open; the returned function settles it. */
function holdNextDiarizationPass(): (result: DiarizationRunResult) => void {
  let resolveDiarization!: (result: DiarizationRunResult) => void;
  runDiarizationMock.mockImplementationOnce(
    () =>
      new Promise<DiarizationRunResult>((resolve) => {
        resolveDiarization = resolve;
      }),
  );
  return (result) => resolveDiarization(result);
}

function holdNextExportWrite(): () => void {
  let releaseWrite!: () => void;
  writeSpeakerTranscriptsMock.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        releaseWrite = () => resolve();
      }),
  );
  return () => releaseWrite();
}

async function resolveInsideAct(
  resolve: (result: DiarizationRunResult) => void,
  result: DiarizationRunResult,
) {
  await act(async () => {
    resolve(result);
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("App state machine (U9)", () => {
  describe("baseline: record mode start -> stop", () => {
    it("exercises the full collaborator call sequence with no races involved", async () => {
      await reachReady();
      const engine = latestEngine();

      fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
      await waitFor(() => expect(deviceState()).toBe("recording"));

      const liveCapture = latestLiveCapture();
      const coordinator = latestCoordinator();
      expect(getUserMediaMock).toHaveBeenCalledTimes(1);
      expect(liveCapture.start).toHaveBeenCalledTimes(1);
      expect(coordinator.start).toHaveBeenCalledTimes(1);
      expect(engine.startLive).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByRole("button", { name: "Aufnahme stoppen" }));
      await waitFor(() => expect(deviceState()).toBe("stopped"));

      expect(liveCapture.stop).toHaveBeenCalledTimes(1);
      expect(engine.stopLive).toHaveBeenCalledTimes(1);
      expect(coordinator.stop).toHaveBeenCalledTimes(1);
    });
  });

  // #1, #4 and #9 (double-start, stop-then-start, meeting double-tap) are gone: they needed the
  // Space-bar control removed on 2026-08-15, and a second click on a disabled button proves nothing.
});

describe("App state machine (U9)", () => {
  describe("#7 annotation across a session boundary (recordingGenerationRef)", () => {
    it("discards a stale diarization result once a new recording has begun", async () => {
      await reachReady();

      fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
      await waitFor(() => expect(deviceState()).toBe("recording"));
      act(() => latestEngine().emitSegment({ text: "Hallo Welt", startMs: 0, endMs: 900 }));
      fireEvent.click(screen.getByRole("button", { name: "Aufnahme stoppen" }));
      await waitFor(() => expect(deviceState()).toBe("stopped"));

      const resolveDiarization = holdNextDiarizationPass();
      // `deviceState` flips to `stopped` before `pendingAnnotation` is parked, so wait for the
      // BUTTON; a plain `getByRole` here was flaky under parallel load.
      const annotateButton = await waitFor(() =>
        screen.getByRole("button", { name: "Sprecher erkennen" }),
      );
      fireEvent.click(annotateButton);
      await waitFor(() => expect(runDiarizationMock).toHaveBeenCalledTimes(1));

      fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
      await waitFor(() => expect(deviceState()).toBe("recording"));

      await resolveInsideAct(resolveDiarization, {
        aligned: [{ text: "Hallo Welt", startMs: 0, endMs: 900, speaker: 0 }],
        timeline: [],
        diarized: true,
      });

      expect(writeSpeakerTranscriptsMock).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole("button", { name: "Aufnahme stoppen" }));
      await waitFor(() => expect(deviceState()).toBe("stopped"));
      expect(document.querySelector(".speaker-view")).toBeNull();
    });
  });
});

describe("App state machine (U9)", () => {
  describe("#7 annotation across a session boundary (recordingGenerationRef)", () => {
    /** The same defect one `await` further in: a recording started while `writeSpeakerTranscripts`
     * is still writing used to inherit the previous run's finished speaker step. */
    it("does not report the speaker step finished for a session that ended during the export write", async () => {
      await reachReady();
      latestCoordinator().sink = { kind: "live-mirror" };

      fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
      await waitFor(() => expect(deviceState()).toBe("recording"));
      act(() => latestEngine().emitSegment({ text: "Hallo Welt", startMs: 0, endMs: 900 }));
      fireEvent.click(screen.getByRole("button", { name: "Aufnahme stoppen" }));
      await waitFor(() => expect(deviceState()).toBe("stopped"));

      const resolveDiarization = holdNextDiarizationPass();
      const releaseWrite = holdNextExportWrite();

      fireEvent.click(
        await waitFor(() => screen.getByRole("button", { name: "Sprecher erkennen" })),
      );
      await waitFor(() => expect(runDiarizationMock).toHaveBeenCalledTimes(1));

      await resolveInsideAct(resolveDiarization, {
        aligned: [{ text: "Hallo Welt", startMs: 0, endMs: 900, speaker: 0 }],
        timeline: [],
        diarized: true,
      });
      await waitFor(() => expect(writeSpeakerTranscriptsMock).toHaveBeenCalledTimes(1));

      fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
      await waitFor(() => expect(deviceState()).toBe("recording"));
      act(() => latestEngine().emitSegment({ text: "Zweite Sitzung", startMs: 0, endMs: 900 }));

      await act(async () => {
        releaseWrite();
        await Promise.resolve();
        await Promise.resolve();
      });

      fireEvent.click(screen.getByRole("button", { name: "Aufnahme stoppen" }));
      await waitFor(() => expect(deviceState()).toBe("stopped"));

      // "Neu erkennen" is the label for a FINISHED speaker step. The new
      // session has not run one, so it must be offered the first-run label.
      expect(await screen.findByRole("button", { name: "Sprecher erkennen" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Neu erkennen" })).toBeNull();
    });
  });
});

describe("App state machine (U9)", () => {
  /** The status line is newest-wins, but "no longer being saved" (R22) must not be displaced by
   * an inconsequential stray rejection. */
  describe("the persistence warning is sticky", () => {
    it('an ordinary run problem does not overwrite "no longer saving"', async () => {
      await reachReady();

      act(() => {
        latestCoordinator().deps.onPersistenceFailure?.({
          what: "audio",
          error: new Error("disk gone"),
        });
      });
      // The STRING, not the node: React updates the same text node in place, so
      // holding the element would compare the new text against itself and the
      // assertion below would pass no matter what.
      const stickyText = (await screen.findByText(/Audio/, { selector: ".run-status__message" }))
        .textContent;

      act(() => {
        window.dispatchEvent(
          new PromiseRejectionEvent("unhandledrejection", {
            promise: Promise.reject(new Error("irgendwas")).catch(
              () => undefined,
            ) as Promise<never>,
            reason: new Error("irgendwas"),
          }),
        );
      });

      expect(document.querySelector(".run-status__message")?.textContent).toBe(stickyText);
    });
  });
});

describe("App state machine (U9)", () => {
  describe("the persistence warning is sticky", () => {
    it("a second persistence failure DOES replace the first — newer news about the same thing", async () => {
      await reachReady();

      act(() => {
        latestCoordinator().deps.onPersistenceFailure?.({
          what: "audio",
          error: new Error("disk gone"),
        });
      });
      const first = document.querySelector(".run-status__message")?.textContent;

      act(() => {
        latestCoordinator().deps.onPersistenceFailure?.({
          what: "transcript",
          error: new Error("disk gone"),
        });
      });

      expect(document.querySelector(".run-status__message")?.textContent).not.toBe(first);
    });

    it("dismissing still clears it — stickiness is against being overwritten, not against the user", async () => {
      await reachReady();

      act(() => {
        latestCoordinator().deps.onPersistenceFailure?.({
          what: "audio",
          error: new Error("disk gone"),
        });
      });
      fireEvent.click(await screen.findByRole("button", { name: "Meldung schliessen" }));

      expect(document.querySelector(".run-status__message")).toBeNull();
    });
  });
});
