// @vitest-environment jsdom
/** App wiring: exactly one real control carries the "next step" cue, numbered like the footer. */

import "@testing-library/jest-dom/vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  deviceState,
  flush,
  latestEngine,
  postHocRunMock,
  reachReady,
  reachReadyWithoutFolder,
  renderApp,
  setUpAppHarness,
  tearDownAppHarness,
} from "./App.main.harness";

vi.mock("./engine/engine", () => import("./App.fakes.harness"));
vi.mock("./audio/liveCapture", () => import("./App.fakes.harness"));
vi.mock("./session/recordingCoordinator", () => import("./App.fakes.harness"));
vi.mock("./storage/sessionStore", () => import("./App.fakes.harness"));
vi.mock("./storage/recovery", () => import("./App.fakes.harness"));
vi.mock("./runtime/wakeLock", () => import("./App.fakes.harness"));
vi.mock("./output/fileSink", () => import("./App.fakes.harness"));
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

function cuedElements(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>("[data-next-step]"));
}

/** The one cued element is the named button, and it carries the footer's step number. */
function expectCueOn(name: string, stepNumber: string) {
  const cued = cuedElements();
  expect(cued).toHaveLength(1);
  const button = screen.getByRole("button", { name });
  expect(cued[0]).toBe(button);
  expect(button).not.toBeDisabled();
  expect(within(button).getByText(stepNumber)).toBeInTheDocument();
}

function expectNoCue() {
  expect(cuedElements()).toHaveLength(0);
}

describe("next-step cue, record mode", () => {
  it('idle: "Modell laden" ("load model") is cued as step 01', async () => {
    renderApp();
    await flush();
    expect(deviceState()).toBe("idle");
    expectCueOn("Modell laden", "01");
  });

  it("downloading: nothing is cued", async () => {
    renderApp();
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Modell laden" }));
    await waitFor(() => expect(deviceState()).toBe("downloading"));
    expectNoCue();
  });

  it('ready without a folder: "Speicherort wählen" ("choose location") is cued as step 02, not the disabled record button', async () => {
    renderApp();
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Modell laden" }));
    act(() => latestEngine().setStatus("ready", { progress: 1 }));
    await waitFor(() => expect(deviceState()).toBe("ready"));
    expectCueOn("Speicherort wählen", "02");
    expect(screen.getByRole("button", { name: "Aufnahme starten" })).not.toHaveAttribute(
      "data-next-step",
    );
  });

  it("ready with a folder: the red record button is cued as step 03", async () => {
    await reachReady();
    expectCueOn("Aufnahme starten", "03");
  });

  it("recording and stopped: nothing is cued", async () => {
    await reachReady();
    fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
    await waitFor(() => expect(deviceState()).toBe("recording"));
    expectNoCue();

    fireEvent.click(screen.getByRole("button", { name: "Aufnahme stoppen" }));
    await waitFor(() => expect(deviceState()).toBe("stopped"));
    expectNoCue();
  });

  it("the record button loses the cue while the info view disables it", async () => {
    await reachReady();
    fireEvent.click(screen.getByRole("button", { name: "So funktioniert es" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Aufnahme starten" })).toBeDisabled(),
    );
    expect(screen.getByRole("button", { name: "Aufnahme starten" })).not.toHaveAttribute(
      "data-next-step",
    );
  });
});

describe("next-step cue, meeting mode", () => {
  it('without a folder: "Ordner wählen" ("choose folder") is cued as step 02', async () => {
    renderApp();
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Modell laden" }));
    act(() => latestEngine().setStatus("ready", { progress: 1 }));
    await waitFor(() => expect(deviceState()).toBe("ready"));
    fireEvent.click(screen.getByRole("radio", { name: "Online Meeting" }));
    expectCueOn("Ordner wählen", "02");
  });

  it("with a folder: the red record button is cued as step 03", async () => {
    await reachReady();
    fireEvent.click(screen.getByRole("radio", { name: "Online Meeting" }));
    expectCueOn("Aufnahme starten", "03");
  });
});

describe("next-step cue, import mode", () => {
  // Owner decision 2026-07-27: the file is picked before the folder, so the folder step is
  // reached through "Datei wählen" ("choose file") until a file is parked.
  it("without a folder: the cue for step 02 sits on the file button, then on the folder button", async () => {
    await reachReadyWithoutFolder();
    expectCueOn("Datei wählen", "02");

    fireEvent.click(screen.getByRole("button", { name: "Datei wählen" }));
    await screen.findByText(/sitzung\.m4a/);
    expectCueOn("Speicherort wählen", "02");
  });

  it('with a folder: "Datei wählen" ("choose file") is cued as step 03, and nothing while importing', async () => {
    postHocRunMock.mockImplementationOnce(() => new Promise(() => {}));
    await reachReady();
    fireEvent.click(screen.getByRole("radio", { name: "Datei laden" }));
    expectCueOn("Datei wählen", "03");

    fireEvent.click(screen.getByRole("button", { name: "Datei wählen" }));
    await waitFor(() => expect(deviceState()).toBe("importing"));
    expectNoCue();
  });
});
