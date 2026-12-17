// @vitest-environment jsdom
/** App wiring: info view, recovery resolution, cancelled pickers. */

import "@testing-library/jest-dom/vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createFileSinkMock,
  deviceState,
  findCrashCandidatesMock,
  flush,
  getUserMediaMock,
  latestEngine,
  latestSessionStore,
  postHocRunMock,
  reachReady,
  reachReadyWithoutFolder,
  recoverSessionMock,
  renderApp,
  setUpAppHarness,
  tearDownAppHarness,
} from "./App.main.harness";
import { setLocale } from "./i18n/locale";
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

/** U5: App-level wiring of the "i" info button (visibility per `deviceState`, `deviceState`
 * unchanged, `Escape`); `InfoView.test.tsx` covers the view's own content. */
describe("U5: info entry point + info pop-up", () => {
  // The suite is pinned to German (`vitest.setup.ts`); restore it so `setLocale('fr')` cannot leak.
  afterEach(() => setLocale("de"));

  it('the "How it works" engraving is visible on idle', async () => {
    renderApp();
    await flush();
    expect(deviceState()).toBe("idle");
    expect(screen.getByRole("button", { name: "So funktioniert es" })).toBeInTheDocument();
  });

  it('the "How it works" engraving is visible while the device rests (ready, stopped) and gone while recording', async () => {
    await reachReady();
    expect(deviceState()).toBe("ready");
    expect(screen.getByRole("button", { name: "So funktioniert es" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
    await waitFor(() => expect(deviceState()).toBe("recording"));
    expect(screen.queryByRole("button", { name: "So funktioniert es" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Aufnahme stoppen" }));
    await waitFor(() => expect(deviceState()).toBe("stopped"));
    expect(screen.getByRole("button", { name: "So funktioniert es" })).toBeInTheDocument();
  });

  it('the "How it works" engraving is absent on the recovery screen', async () => {
    findCrashCandidatesMock.mockResolvedValueOnce([
      {
        id: "sess-crash-info",
        status: "active",
        heartbeatAt: 5_000,
        lastSegmentSeq: 0,
        createdAt: 1_000,
      },
    ]);
    renderApp();
    await waitFor(() => expect(deviceState()).toBe("recovery"));
    expect(screen.queryByRole("button", { name: "So funktioniert es" })).toBeNull();
  });
});

describe("U5: info entry point + info pop-up", () => {
  afterEach(() => setLocale("de"));

  it('clicking "How it works" opens the info pop-up WITHOUT changing deviceState, and "Zurück" ("back") closes it again', async () => {
    await reachReady();
    expect(deviceState()).toBe("ready");

    fireEvent.click(screen.getByRole("button", { name: "So funktioniert es" }));
    expect(deviceState()).toBe("ready"); // KTD8 — unchanged
    expect(screen.getByText("Was hier passiert")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Zurück" }));
    expect(deviceState()).toBe("ready"); // still unchanged
    expect(screen.queryByText("Was hier passiert")).toBeNull();
    expect(screen.getByRole("button", { name: "So funktioniert es" })).toBeInTheDocument();
  });

  it("Escape closes the info view; a second Escape does nothing further", async () => {
    await reachReady();
    fireEvent.click(screen.getByRole("button", { name: "So funktioniert es" }));
    expect(screen.getByText("Was hier passiert")).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(deviceState()).toBe("ready");
    expect(screen.queryByText("Was hier passiert")).toBeNull();

    expect(() => fireEvent.keyDown(window, { key: "Escape" })).not.toThrow();
    expect(deviceState()).toBe("ready");
    expect(screen.queryByText("Was hier passiert")).toBeNull();
  });
});

describe("U5: info entry point + info pop-up", () => {
  afterEach(() => setLocale("de"));

  // Code-review finding 1: the RecordButton had no guard against the info view and a click
  // started a recording behind it.
  it("a click on the red button while the info view is open does nothing; after closing it, the click starts normally", async () => {
    await reachReady();
    getUserMediaMock.mockClear();

    fireEvent.click(screen.getByRole("button", { name: "So funktioniert es" }));
    expect(screen.getByText("Was hier passiert")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
    expect(getUserMediaMock).not.toHaveBeenCalled();
    expect(deviceState()).toBe("ready"); // never moved to 'recording'

    fireEvent.click(screen.getByRole("button", { name: "Zurück" }));
    fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
    await waitFor(() => expect(deviceState()).toBe("recording"));
    expect(getUserMediaMock).toHaveBeenCalledTimes(1);
  });

  it('setLocale("fr") renders the info view in the foreign-language table (spot check)', async () => {
    await reachReady();
    act(() => setLocale("fr"));
    fireEvent.click(screen.getByRole("button", { name: "Comment ça marche" }));
    expect(screen.getByText("Ce qui se passe ici")).toBeInTheDocument();
  });
});

const crashCandidateRecord: SessionRecord = {
  id: "sess-crash-2",
  status: "active",
  heartbeatAt: 5_000,
  lastSegmentSeq: 0,
  createdAt: 1_000,
};

/** `FakeSessionStoreInstance` does not declare `closeSession`; the fake has it, so cast once here. */
function closeSessionOfLatestStore(): ReturnType<typeof vi.fn> {
  return (latestSessionStore() as unknown as { closeSession: ReturnType<typeof vi.fn> })
    .closeSession;
}

describe("recovery resolution: what the store and the transcript are told", () => {
  it('"Verwerfen" ("Discard") closes exactly the offered Session Record in the store', async () => {
    findCrashCandidatesMock.mockResolvedValueOnce([crashCandidateRecord]);
    renderApp();
    await waitFor(() => expect(deviceState()).toBe("recovery"));

    fireEvent.click(screen.getByRole("button", { name: "Verwerfen" }));

    await waitFor(() => expect(closeSessionOfLatestStore()).toHaveBeenCalledTimes(1));
    expect(closeSessionOfLatestStore()).toHaveBeenCalledWith(
      crashCandidateRecord.id,
      expect.any(Number),
    );
  });

  it('"Fortsetzen" ("Resume") does not close the Session Record itself', async () => {
    findCrashCandidatesMock.mockResolvedValueOnce([crashCandidateRecord]);
    renderApp();
    await waitFor(() => expect(deviceState()).toBe("recovery"));

    fireEvent.click(screen.getByRole("button", { name: "Fortsetzen" }));

    await waitFor(() => expect(recoverSessionMock).toHaveBeenCalledTimes(1));
    expect(closeSessionOfLatestStore()).not.toHaveBeenCalled();
  });

  it("a crash candidate that cannot be recovered leaves the offer without landing on the stopped screen", async () => {
    findCrashCandidatesMock.mockResolvedValueOnce([crashCandidateRecord]);
    recoverSessionMock.mockResolvedValueOnce(null);
    renderApp();
    await waitFor(() => expect(deviceState()).toBe("recovery"));
    act(() => latestEngine().setStatus("ready", { progress: 1 }));

    fireEvent.click(screen.getByRole("button", { name: "Fortsetzen" }));

    await waitFor(() => expect(deviceState()).not.toBe("recovery"));
    expect(deviceState()).toBe("ready");
    expect(screen.queryByRole("button", { name: "Fortsetzen" })).toBeNull();
  });
});

describe("recovery resolution: which crash candidate is offered", () => {
  it("with several crash candidates the first one is offered", async () => {
    findCrashCandidatesMock.mockResolvedValueOnce([
      crashCandidateRecord,
      { ...crashCandidateRecord, id: "sess-crash-3" },
    ]);
    renderApp();
    await waitFor(() => expect(deviceState()).toBe("recovery"));

    fireEvent.click(screen.getByRole("button", { name: "Verwerfen" }));

    await waitFor(() =>
      expect(closeSessionOfLatestStore()).toHaveBeenCalledWith(
        crashCandidateRecord.id,
        expect.any(Number),
      ),
    );
    expect(closeSessionOfLatestStore()).toHaveBeenCalledTimes(1);
  });
});

describe("File Import and Local Recording: a cancelled folder picker", () => {
  it("keeps the picked file parked, and the next folder pick still launches it", async () => {
    await reachReadyWithoutFolder();
    fireEvent.click(screen.getByRole("button", { name: "Datei wählen" }));
    const chooseLocation = await screen.findByRole("button", { name: "Speicherort wählen" });

    createFileSinkMock.mockRejectedValueOnce(new DOMException("closed", "AbortError"));
    fireEvent.click(chooseLocation);
    await flush();

    expect(postHocRunMock).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Speicherort wählen" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Speicherort wählen" }));
    await waitFor(() => expect(postHocRunMock).toHaveBeenCalledTimes(1));
  });

  it("in Local Recording stays on the folder step and does not ask for the microphone", async () => {
    renderApp();
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Modell laden" }));
    act(() => latestEngine().setStatus("ready", { progress: 1 }));
    const chooseLocation = await screen.findByRole("button", { name: "Speicherort wählen" });

    createFileSinkMock.mockRejectedValueOnce(new DOMException("closed", "AbortError"));
    fireEvent.click(chooseLocation);
    await flush();

    expect(screen.getByRole("button", { name: "Speicherort wählen" })).toBeInTheDocument();
    expect(getUserMediaMock).not.toHaveBeenCalled();
  });
});

// Lives here, not in `App.recovery.test.tsx`: that harness has no import path
// (no file-picker or post-hoc mock). The latch-only case after a refused
// microphone is already pinned there ("one-shot latch — mic-denied").
describe("File Import: a late crash-candidate lookup", () => {
  it("is refused once an import has been started", async () => {
    // Hand-held promise: this suite has no shared `deferred()` helper.
    let resolveLookup!: (records: SessionRecord[]) => void;
    findCrashCandidatesMock.mockReturnValueOnce(
      new Promise<SessionRecord[]>((resolve) => {
        resolveLookup = resolve;
      }),
    );
    await reachReady();
    fireEvent.click(screen.getByRole("radio", { name: "Datei laden" }));
    fireEvent.click(screen.getByRole("button", { name: "Datei wählen" }));
    await waitFor(() => expect(postHocRunMock).toHaveBeenCalledTimes(1));

    await act(async () => {
      resolveLookup([crashCandidateRecord]);
      await Promise.resolve();
    });
    await flush();

    expect(deviceState()).not.toBe("recovery");
    expect(screen.queryByRole("button", { name: "Fortsetzen" })).toBeNull();
  });
});

describe("the info view and the keyboard", () => {
  it("a key other than Escape leaves the info view open", async () => {
    await reachReady();
    fireEvent.click(screen.getByRole("button", { name: "So funktioniert es" }));

    fireEvent.keyDown(window, { key: "Enter" });
    fireEvent.keyDown(window, { key: "Esc" });

    expect(screen.getByText("Was hier passiert")).toBeInTheDocument();
  });
});
