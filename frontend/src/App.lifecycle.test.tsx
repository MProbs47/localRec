// @vitest-environment jsdom
/** App wiring: S2 wipe, wake lock, speaker chips. */

import "@testing-library/jest-dom/vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createFileSinkMock,
  deleteFallbackArtifactsMock,
  deviceState,
  flush,
  latestCoordinator,
  latestEngine,
  latestSessionStore,
  reachReady,
  renderApp,
  runDiarizationMock,
  setUpAppHarness,
  tearDownAppHarness,
  writeSpeakerTranscriptsMock,
} from "./App.main.harness";
import { getBrowserWakeLockProvider } from "./runtime/wakeLock";

vi.mock("./engine/engine", () => import("./App.fakes.harness"));
vi.mock("./audio/liveCapture", () => import("./App.fakes.harness"));
vi.mock("./session/recordingCoordinator", () => import("./App.fakes.harness"));
vi.mock("./storage/sessionStore", () => import("./App.fakes.harness"));
vi.mock("./storage/recovery", () => import("./App.fakes.harness"));
vi.mock("./runtime/wakeLock", () => import("./App.fakes.harness"));
vi.mock("./output/fileSink", () => import("./App.fakes.harness"));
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

vi.mock("./audio/recorder", () => import("./App.fakes.harness"));
vi.mock("./session/postHocRun", () => import("./App.fakes.harness"));
vi.mock("./session/diarizationRun", () => import("./App.fakes.harness"));
vi.mock("./input/audioFileSource", () => import("./App.fakes.harness"));
vi.mock("./output/writeSpeakerTranscripts", () => import("./App.fakes.harness"));

beforeEach(setUpAppHarness);
afterEach(tearDownAppHarness);

let reloadMock: ReturnType<typeof vi.fn>;
const realLocation = window.location;

function stubReloadingLocation() {
  reloadMock = vi.fn();
  Object.defineProperty(window, "location", {
    configurable: true,
    value: { ...realLocation, reload: reloadMock },
  });
}

function restoreLocationAndCaches() {
  Object.defineProperty(window, "location", { configurable: true, value: realLocation });
  Reflect.deleteProperty(globalThis, "caches");
}

describe("App state machine (U9)", () => {
  describe("S2 wipe (privacy hardening [F2])", () => {
    // Privacy guarantee of the "clear with refresh" engraving: a reload alone does NOT clear
    // `SessionStore`'s IndexedDB rows or the OPFS fallback artifacts, so both are wiped BEFORE it.
    beforeEach(stubReloadingLocation);
    afterEach(restoreLocationAndCaches);

    it('"Neu beginnen" ("clear with refresh") wipes SessionStore + the OPFS fallback artifacts, then reloads the page', async () => {
      renderApp();
      await flush();
      fireEvent.click(screen.getByRole("button", { name: "Modell laden" }));
      act(() => latestEngine().setStatus("ready", { progress: 1 }));
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Speicherort wählen" })).toBeInTheDocument(),
      );

      fireEvent.click(screen.getByRole("button", { name: "Neu beginnen" }));
      fireEvent.click(screen.getByRole("button", { name: "Löschen" }));

      await waitFor(() => expect(reloadMock).toHaveBeenCalledTimes(1));
      expect(latestSessionStore().deleteAllSessions).toHaveBeenCalledTimes(1);
      expect(deleteFallbackArtifactsMock).toHaveBeenCalledTimes(1);
    });
  });
});

describe("App state machine (U9)", () => {
  describe("S2 wipe (privacy hardening [F2])", () => {
    beforeEach(stubReloadingLocation);
    afterEach(restoreLocationAndCaches);

    // The same click must also make the reload bring the CURRENT build (app-shell wipe, sparing
    // `onnx-runtime-wasm`). Cache Storage doesn't exist in jsdom, so the API surface is defined here.
    it("also drops the cached app shell — but never the ONNX-Runtime WASM cache", async () => {
      const deleted: string[] = [];
      Object.defineProperty(globalThis, "caches", {
        configurable: true,
        value: {
          keys: async () => [
            "workbox-precache-v2-https://localrec.pages.dev/",
            "onnx-runtime-wasm",
          ],
          delete: async (name: string) => {
            deleted.push(name);
            return true;
          },
        },
      });

      renderApp();
      await flush();
      fireEvent.click(screen.getByRole("button", { name: "Modell laden" }));
      act(() => latestEngine().setStatus("ready", { progress: 1 }));
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Speicherort wählen" })).toBeInTheDocument(),
      );

      fireEvent.click(screen.getByRole("button", { name: "Neu beginnen" }));
      fireEvent.click(screen.getByRole("button", { name: "Löschen" }));

      await waitFor(() => expect(reloadMock).toHaveBeenCalledTimes(1));
      expect(deleted).toEqual(["workbox-precache-v2-https://localrec.pages.dev/"]);
    });
  });
});

describe("App state machine (U9)", () => {
  describe("S2 wipe (privacy hardening [F2])", () => {
    beforeEach(stubReloadingLocation);
    afterEach(restoreLocationAndCaches);

    it("a failing wipe still reloads — the refresh the label promises is never swallowed by a storage error", async () => {
      renderApp();
      await flush();
      fireEvent.click(screen.getByRole("button", { name: "Modell laden" }));
      act(() => latestEngine().setStatus("ready", { progress: 1 }));
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Speicherort wählen" })).toBeInTheDocument(),
      );

      latestSessionStore().deleteAllSessions.mockRejectedValueOnce(new Error("IndexedDB blocked"));

      fireEvent.click(screen.getByRole("button", { name: "Neu beginnen" }));
      fireEvent.click(screen.getByRole("button", { name: "Löschen" }));

      await waitFor(() => expect(reloadMock).toHaveBeenCalledTimes(1));
    });

    it("is not offered mid-recording — a reload there would drop the running session", async () => {
      await reachReady();
      expect(screen.getByRole("button", { name: "Neu beginnen" })).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
      await waitFor(() => expect(deviceState()).toBe("recording"));
      expect(screen.queryByRole("button", { name: "Neu beginnen" })).toBeNull();
    });
  });
});

/** The only way to the `WakeLockController` fake: the controller hands it to the coordinator
 * as `deps.wakeLock`. */
function wakeLockHandle(): ReturnType<typeof vi.fn> {
  return (
    latestCoordinator().deps as unknown as {
      wakeLock: { handleVisibilityChange: ReturnType<typeof vi.fn> };
    }
  ).wakeLock.handleVisibilityChange;
}

function showPage(state: "hidden" | "visible") {
  const spy = vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  spy.mockRestore();
}

describe("wake lock follows the page visibility", () => {
  it("passes each visibility change on to the wake lock", async () => {
    vi.mocked(getBrowserWakeLockProvider).mockReturnValueOnce({} as never);
    renderApp();
    await flush();

    showPage("hidden");
    showPage("visible");

    expect(wakeLockHandle().mock.calls).toEqual([["hidden"], ["visible"]]);
  });

  it("a wake lock that rejects on a visibility change reports nothing", async () => {
    vi.mocked(getBrowserWakeLockProvider).mockReturnValueOnce({} as never);
    renderApp();
    await flush();
    wakeLockHandle().mockRejectedValueOnce(new Error("lock refused"));

    showPage("hidden");
    await flush();

    expect(document.querySelector(".run-status__code")).toBeNull();
  });
});

describe("wake lock: the visibility listener's lifetime and guard", () => {
  it("stops listening for visibility changes once the app is unmounted", async () => {
    vi.mocked(getBrowserWakeLockProvider).mockReturnValueOnce({} as never);
    const { unmount } = renderApp();
    await flush();
    const handle = wakeLockHandle();

    unmount();
    showPage("hidden");

    expect(handle).not.toHaveBeenCalled();
  });

  it("without a wake lock provider a visibility change is ignored, with no error on the status line", async () => {
    renderApp();
    await flush();

    showPage("hidden");
    await flush();

    expect(document.querySelector(".run-status__code")).toBeNull();
    expect(deviceState()).toBe("idle");
  });
});

describe("speaker count chips and renaming after Annotation", () => {
  async function reachStoppedWithTranscript() {
    await reachReady();
    latestCoordinator().sink = await createFileSinkMock();
    fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
    await waitFor(() => expect(deviceState()).toBe("recording"));
    act(() => latestEngine().emitSegment({ text: "Hallo Welt", startMs: 0, endMs: 900 }));
    fireEvent.click(screen.getByRole("button", { name: "Aufnahme stoppen" }));
    await waitFor(() => expect(deviceState()).toBe("stopped"));
  }

  const aligned = [{ text: "Hallo Welt", startMs: 0, endMs: 900, speaker: 0 }];

  it("a chosen speaker count is handed to the Annotation run", async () => {
    await reachStoppedWithTranscript();

    fireEvent.click(await screen.findByRole("button", { name: "3" }));
    expect(screen.getByRole("button", { name: "3" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "Sprecher erkennen" }));

    await waitFor(() => expect(runDiarizationMock).toHaveBeenCalledTimes(1));
    expect(runDiarizationMock.mock.calls[0][0]).toMatchObject({ knownSpeakerCount: 3 });
  });

  it('"Auto" takes a previously chosen count back', async () => {
    await reachStoppedWithTranscript();

    fireEvent.click(await screen.findByRole("button", { name: "5" }));
    expect(screen.getByRole("button", { name: "5" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "Auto" }));
    expect(screen.getByRole("button", { name: "Auto" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "5" })).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(screen.getByRole("button", { name: "Sprecher erkennen" }));

    await waitFor(() => expect(runDiarizationMock).toHaveBeenCalledTimes(1));
    expect(runDiarizationMock.mock.calls[0][0].knownSpeakerCount).toBeUndefined();
  });

  it("a renamed speaker is written into the exported speaker transcript again", async () => {
    await reachStoppedWithTranscript();
    runDiarizationMock.mockResolvedValueOnce({ aligned, timeline: [], diarized: true });
    fireEvent.click(await screen.findByRole("button", { name: "Sprecher erkennen" }));
    await waitFor(() => expect(writeSpeakerTranscriptsMock).toHaveBeenCalledTimes(1));

    fireEvent.change(await screen.findByLabelText("Name für Sprecher 1"), {
      target: { value: "Anna" },
    });

    await waitFor(() => expect(writeSpeakerTranscriptsMock).toHaveBeenCalledTimes(2));
    expect(screen.getByDisplayValue("Anna")).toBeInTheDocument();
    const options = writeSpeakerTranscriptsMock.mock.calls[1][3];
    expect(options?.speakerName?.(0)).toBe("Anna");
  });
});
