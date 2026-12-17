// @vitest-environment jsdom
/** App wiring: record setup, fallback honesty, consent note. */

import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { act, StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App";
import { fakeAppendableFile } from "./App.main.fakes.harness";
import {
  createFileSinkMock,
  deviceState,
  type FakeEngineInstance,
  fakeStream,
  flush,
  getUserMediaMock,
  latestCoordinator,
  latestEngine,
  latestLiveCapture,
  latestTranscriptStore,
  reachReady,
  renderApp,
  setUpAppHarness,
  silentClock,
  tearDownAppHarness,
} from "./App.main.harness";
import { Engine } from "./engine/engine";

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

/**
 * Regression lock for the DEV-only "Modell laden bleibt bei 0 %" hang: StrictMode's unmount
 * cleanup used to `dispose()` the singleton Engine, so the remount's `initialize()` posted to a
 * terminated worker and never resolved. Engine's lifetime is the component's, not the effect's.
 */
describe("StrictMode double-mount (DEV) — model load must survive the remount", () => {
  function engineInstances(): FakeEngineInstance[] {
    return (Engine as unknown as { instances: FakeEngineInstance[] }).instances;
  }

  it("keeps the single Engine (and its transcription worker) alive across the remount", async () => {
    const before = engineInstances().length;
    render(
      <StrictMode>
        <App clock={silentClock} />
      </StrictMode>,
    );
    await flush();

    expect(engineInstances().length - before).toBe(1);
    expect(latestEngine().dispose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Modell laden" }));
    expect(latestEngine().load).toHaveBeenCalledTimes(1);
    act(() => latestEngine().setStatus("ready", { progress: 1 }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Aufnahme starten" })).toBeInTheDocument(),
    );

    act(() => latestEngine().emitSegment({ text: "Hallo Welt", startMs: 0, endMs: 900 }));
    expect(latestTranscriptStore().size).toBe(1);
  });
});

/** Regression lock for hardware test 01, finding 1: record mode is folder-first, so one setup
 * click does folder then mic, and the red button afterwards only starts. */
describe("record mode setup order (hardware test 01, finding 1)", () => {
  it("takes the folder before the mic, instructs on screen, and starts without any dialog", async () => {
    const order: string[] = [];
    createFileSinkMock.mockImplementationOnce(async () => {
      order.push("folder");
      return {
        kind: "live-mirror",
        name: "Testordner",
        openFile: vi.fn(async () => fakeAppendableFile()),
      } as never;
    });
    getUserMediaMock.mockImplementationOnce(async () => {
      order.push("mic");
      return fakeStream("mic");
    });

    renderApp();
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Modell laden" }));
    act(() => latestEngine().setStatus("ready", { progress: 1 }));
    await waitFor(() => expect(deviceState()).toBe("ready"));

    expect(screen.getByRole("button", { name: "Aufnahme starten" })).toBeDisabled();
    const setup = screen.getByRole("button", { name: "Speicherort wählen" });

    fireEvent.click(setup);
    await waitFor(() => expect(getUserMediaMock).toHaveBeenCalled());
    expect(order).toEqual(["folder", "mic"]); // …in THAT order — the whole point

    expect(screen.getByText(/roten Knopf in der Mitte die Aufnahme starten/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Aufnahme starten" })).not.toBeDisabled();

    createFileSinkMock.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
    await waitFor(() => expect(deviceState()).toBe("recording"));
    expect(createFileSinkMock).not.toHaveBeenCalled();
  });
});

/** Hardware test 01, finding 2: the `DeviceKnob` reset is gone, so the "clear with refresh"
 * engraving on the finished screen must stay reachable and a reload drops the folder. */
describe("finding 2: a finished recording still has a way back to a fresh storage location", () => {
  const realLocation = window.location;
  let reloadMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    reloadMock = vi.fn();
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...realLocation, reload: reloadMock },
    });
  });

  afterEach(() => {
    Object.defineProperty(window, "location", { configurable: true, value: realLocation });
  });

  it("the engraving is offered on the stopped screen and reloads from there", async () => {
    await reachReady();

    fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
    await waitFor(() => expect(deviceState()).toBe("recording"));
    act(() => latestEngine().emitSegment({ text: "Hallo Welt", startMs: 0, endMs: 900 }));
    fireEvent.click(screen.getByRole("button", { name: "Aufnahme stoppen" }));
    await waitFor(() => expect(deviceState()).toBe("stopped"));

    // Otherwise the finished screen is a dead end: the red button would append into the FIRST
    // recording's `transkript.*` files.
    fireEvent.click(screen.getByRole("button", { name: "Löschen & neu laden" }));
    await waitFor(() => expect(reloadMock).toHaveBeenCalledTimes(1));
  });
});

/** Firefox/Safari fallback-honesty fix: with no File System Access API `createFileSink()`
 * resolves to the OPFS `FallbackSink`; App must not read that like a chosen folder (setup copy,
 * `Steps`) and `StoppedScreen` must offer the download. */
describe("Firefox/Safari fallback-honesty fix", () => {
  it('shows honest "kein Ordner-Zugriff" ("no folder access") copy instead of "Speicherort gewählt" ("storage location chosen") when createFileSink resolves the fallback sink', async () => {
    createFileSinkMock.mockImplementationOnce(
      async () =>
        ({
          kind: "fallback",
          name: undefined,
          openFile: vi.fn(async () => fakeAppendableFile()),
        }) as never,
    );

    renderApp();
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Modell laden" }));
    act(() => latestEngine().setStatus("ready", { progress: 1 }));
    await waitFor(() => expect(deviceState()).toBe("ready"));

    fireEvent.click(screen.getByRole("button", { name: "Speicherort wählen" }));
    await waitFor(() => expect(getUserMediaMock).toHaveBeenCalled());

    expect(
      screen.getByText(
        "Kein direkter Ordner-Zugriff in diesem Browser — die Dateien gibt es am Ende als Download. Mikrofon freigegeben.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("Speicherort gewählt. Mikrofon freigegeben."),
    ).not.toBeInTheDocument();
    expect(screen.getByText("Kein Ordner-Zugriff — im Browser gespeichert")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Aufnahme starten" })).not.toBeDisabled();
  });
});

describe("Firefox/Safari fallback-honesty fix", () => {
  it("offers a download link for every trapped file once a fallback session stops", async () => {
    await reachReady();

    const fallbackFiles = new Map<string, Blob>([
      ["transkript.txt", new Blob(["hallo welt"], { type: "text/plain" })],
    ]);
    // What the REAL coordinator retains as `.sink` after `start()` resolves with a fallback sink.
    (latestCoordinator() as unknown as { sink: unknown }).sink = {
      kind: "fallback",
      collectDownloads: vi.fn(async () => fallbackFiles),
    };

    fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
    await waitFor(() => expect(deviceState()).toBe("recording"));
    fireEvent.click(screen.getByRole("button", { name: "Aufnahme stoppen" }));
    await waitFor(() => expect(deviceState()).toBe("stopped"));

    await waitFor(() =>
      expect(screen.getByRole("link", { name: "transkript.txt" })).toBeInTheDocument(),
    );
    expect(screen.getByText("Im Browser gespeichert — Download unten")).toBeInTheDocument();
  });
});

// Code-review finding 2: the fall-through ready display (folder set, `RecordSetupView` skipped)
// is reached the way `startRecording`'s catch reaches it: `liveCapture.start()` fails.
describe("code-review finding 2: consent note on the fall-through ready display", () => {
  it("shows the consent sentence on the fall-through demo-loop ready display too, not only in RecordSetupView", async () => {
    await reachReady();

    latestLiveCapture().start.mockRejectedValueOnce(new Error("boom"));
    fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
    await waitFor(() => expect(deviceState()).toBe("ready"));

    expect(
      screen.queryByText("Bereit. Mit dem roten Knopf in der Mitte die Aufnahme starten."),
    ).toBeNull();

    expect(
      screen.getByText(
        "Mit dem Start bestätigst du: Alle Teilnehmenden wissen von der Aufnahme und sind einverstanden.",
      ),
    ).toBeInTheDocument();
  });
});

/** Owner feedback (2026-07-26): the record button cuts the last line of a ready display in
 * half, so the consent sentence (R11) sits above the language dropdown; a DOM-order lock. */
describe("owner feedback: the consent sentence sits ABOVE the language dropdown on both ready displays", () => {
  function consentPrecedesLanguageSelect() {
    const consent = screen.getByText(
      "Mit dem Start bestätigst du: Alle Teilnehmenden wissen von der Aufnahme und sind einverstanden.",
    );
    const language = screen.getByLabelText("Sprache der Aufnahme");
    // Node.DOCUMENT_POSITION_FOLLOWING (4): `language` comes after `consent`.
    return (consent.compareDocumentPosition(language) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
  }

  it("RecordSetupView ready branch", async () => {
    await reachReady();
    expect(
      screen.getByText("Bereit. Mit dem roten Knopf in der Mitte die Aufnahme starten."),
    ).toBeInTheDocument();
    expect(consentPrecedesLanguageSelect()).toBe(true);
  });

  it("fall-through demo-loop ready display", async () => {
    await reachReady();
    latestLiveCapture().start.mockRejectedValueOnce(new Error("boom"));
    fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
    await waitFor(() => expect(deviceState()).toBe("ready"));

    expect(
      screen.queryByText("Bereit. Mit dem roten Knopf in der Mitte die Aufnahme starten."),
    ).toBeNull();
    expect(consentPrecedesLanguageSelect()).toBe(true);
  });
});
