// @vitest-environment jsdom
/** App wiring: "Neu beginnen" ("start over") always asks once, in place: the first click shows
 * the explanation for the storage kind plus "Löschen" ("delete") and "Abbrechen" ("cancel");
 * no hint is shown before that, and the control is gone while speakers are detected. */

import "@testing-library/jest-dom/vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  deleteFallbackArtifactsMock,
  deviceState,
  flush,
  latestCoordinator,
  latestEngine,
  latestSessionStore,
  reachReady,
  runDiarizationMock,
  setUpAppHarness,
  tearDownAppHarness,
} from "./App.main.harness";
import { t } from "./i18n";
import type { DiarizationRunResult } from "./session/diarizationRun";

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

const CLEAR = "Neu beginnen";
const DELETE = "Löschen";
const CANCEL = "Abbrechen";
const INFO = "So funktioniert es";
const FOLDER_CLAIM = /gewählten Ordner/;

const realLocation = window.location;
let reloadMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  setUpAppHarness();
  reloadMock = vi.fn();
  Object.defineProperty(window, "location", {
    configurable: true,
    value: { ...realLocation, reload: reloadMock },
  });
});

afterEach(() => {
  Object.defineProperty(window, "location", { configurable: true, value: realLocation });
  tearDownAppHarness();
});

/** Records one segment and stops. With `fallback`, the coordinator retains the OPFS `FallbackSink`
 * the way the REAL one does after `start()` (same move as the fallback download test). */
async function reachStopped(fallback: boolean) {
  await reachReady();
  if (fallback) {
    (latestCoordinator() as unknown as { sink: unknown }).sink = {
      kind: "fallback",
      collectDownloads: vi.fn(async () => new Map<string, Blob>()),
    };
  }
  fireEvent.click(screen.getByRole("button", { name: "Aufnahme starten" }));
  await waitFor(() => expect(deviceState()).toBe("recording"));
  act(() => latestEngine().emitSegment({ text: "Hallo Welt", startMs: 0, endMs: 900 }));
  fireEvent.click(screen.getByRole("button", { name: "Aufnahme stoppen" }));
  await waitFor(() => expect(deviceState()).toBe("stopped"));
}

function expectNothingDeleted() {
  expect(reloadMock).not.toHaveBeenCalled();
  expect(latestSessionStore().deleteAllSessions).not.toHaveBeenCalled();
  expect(deleteFallbackArtifactsMock).not.toHaveBeenCalled();
}

describe("start over: no permanent hint", () => {
  it("shows no clear explanation on the start screen before the first click", async () => {
    await reachReady();

    expect(screen.getByRole("button", { name: CLEAR })).toBeInTheDocument();
    expect(screen.queryByText(t("clear.withRefreshHint"))).toBeNull();
    expect(screen.queryByText(t("clear.withRefreshHintFallback"))).toBeNull();
  });

  it.each([false, true])(
    "shows no clear explanation on the stopped screen before the first click (fallback: %s)",
    async (fallback) => {
      await reachStopped(fallback);

      expect(screen.getByRole("button", { name: CLEAR })).toBeInTheDocument();
      expect(screen.queryByText(t("clear.withRefreshHint"))).toBeNull();
      expect(screen.queryByText(t("clear.withRefreshHintFallback"))).toBeNull();
    },
  );
});

describe("start over: the first click asks in place", () => {
  it('with a chosen folder: shows the folder explanation, "Löschen" ("delete") and "Abbrechen" ("cancel"), focuses "Abbrechen", deletes nothing', async () => {
    await reachStopped(false);

    fireEvent.click(screen.getByRole("button", { name: CLEAR }));
    await flush();

    expect(screen.getByText(t("clear.withRefreshHint"))).toBeVisible();
    expect(screen.getByRole("button", { name: DELETE })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: CANCEL })).toHaveFocus();
    expect(screen.queryByRole("button", { name: CLEAR })).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expectNothingDeleted();
  });

  it("in fallback: shows the browser-storage explanation and nothing claims a chosen folder", async () => {
    await reachStopped(true);

    fireEvent.click(screen.getByRole("button", { name: CLEAR }));
    await flush();

    expect(screen.getByText(t("clear.withRefreshHintFallback"))).toBeVisible();
    expect(screen.getByRole("button", { name: CANCEL })).toHaveFocus();
    expect(document.body.textContent).not.toMatch(FOLDER_CLAIM);
    for (const el of document.querySelectorAll("[title]")) {
      expect(el.getAttribute("title")).not.toMatch(FOLDER_CLAIM);
    }
    expectNothingDeleted();
  });
});

describe("start over: the second step decides", () => {
  it.each([false, true])(
    '"Löschen" ("delete") wipes and reloads (fallback: %s)',
    async (fallback) => {
      await reachStopped(fallback);

      fireEvent.click(screen.getByRole("button", { name: CLEAR }));
      fireEvent.click(await waitFor(() => screen.getByRole("button", { name: DELETE })));

      await waitFor(() => expect(reloadMock).toHaveBeenCalledTimes(1));
      expect(latestSessionStore().deleteAllSessions).toHaveBeenCalledTimes(1);
      expect(deleteFallbackArtifactsMock).toHaveBeenCalledTimes(1);
    },
  );

  it('"Abbrechen" ("cancel") restores the single button and its focus without deleting', async () => {
    await reachStopped(false);

    fireEvent.click(screen.getByRole("button", { name: CLEAR }));
    fireEvent.click(await waitFor(() => screen.getByRole("button", { name: CANCEL })));
    await flush();

    expect(screen.getByRole("button", { name: CLEAR })).toHaveFocus();
    expect(screen.queryByRole("button", { name: DELETE })).toBeNull();
    expect(screen.queryByText(t("clear.withRefreshHint"))).toBeNull();
    expectNothingDeleted();
  });

  it("Escape restores the single button and its focus without deleting", async () => {
    await reachStopped(true);

    fireEvent.click(screen.getByRole("button", { name: CLEAR }));
    const cancel = await waitFor(() => screen.getByRole("button", { name: CANCEL }));
    fireEvent.keyDown(cancel, { key: "Escape" });
    await flush();

    expect(screen.getByRole("button", { name: CLEAR })).toHaveFocus();
    expect(screen.queryByRole("button", { name: DELETE })).toBeNull();
    expect(screen.queryByText(t("clear.withRefreshHintFallback"))).toBeNull();
    expectNothingDeleted();
  });
});

describe("start over: the open question stays until answered", () => {
  it('the open question takes the whole row: "So funktioniert es" ("how it works") is hidden until it is answered', async () => {
    await reachStopped(false);

    fireEvent.click(screen.getByRole("button", { name: CLEAR }));
    await flush();
    expect(screen.queryByRole("button", { name: INFO })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: CANCEL }));
    await flush();
    expect(screen.getByRole("button", { name: INFO })).toBeInTheDocument();
  });

  it("leaving with the mouse does not cancel the question", async () => {
    await reachStopped(false);

    fireEvent.click(screen.getByRole("button", { name: CLEAR }));
    const cancel = await waitFor(() => screen.getByRole("button", { name: CANCEL }));
    fireEvent.mouseLeave(cancel);
    fireEvent.mouseLeave(screen.getByRole("button", { name: DELETE }));
    await flush();

    expect(screen.getByRole("button", { name: DELETE })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: CANCEL })).toBeInTheDocument();
  });
});

describe("start over: only Escape answers from the keyboard", () => {
  it.each([
    ["Shift+Tab", { key: "Tab", shiftKey: true }],
    ["Tab", { key: "Tab" }],
    ["Enter", { key: "Enter" }],
    ["a letter", { key: "a" }],
  ])("%s inside the open question leaves it open and deletes nothing", async (_name, init) => {
    await reachStopped(false);

    fireEvent.click(screen.getByRole("button", { name: CLEAR }));
    const cancel = await waitFor(() => screen.getByRole("button", { name: CANCEL }));
    expect(cancel).toHaveFocus();
    fireEvent.keyDown(cancel, init);
    await flush();

    expect(screen.getByText(t("clear.withRefreshHint"))).toBeVisible();
    expect(screen.getByRole("button", { name: DELETE })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: CANCEL })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: CLEAR })).toBeNull();
    expectNothingDeleted();
  });
});

describe("start over: hidden while speakers are detected", () => {
  it('renders neither "Neu beginnen" ("start over") nor "So funktioniert es" ("how it works") while the annotation runs, and both again after it', async () => {
    await reachStopped(false);
    let resolveDiarization!: (result: DiarizationRunResult) => void;
    runDiarizationMock.mockImplementationOnce(
      () =>
        new Promise<DiarizationRunResult>((resolve) => {
          resolveDiarization = resolve;
        }),
    );

    fireEvent.click(await waitFor(() => screen.getByRole("button", { name: "Sprecher erkennen" })));
    await waitFor(() => expect(runDiarizationMock).toHaveBeenCalledTimes(1));
    await flush();

    expect(screen.queryByRole("button", { name: CLEAR })).toBeNull();
    expect(screen.queryByRole("button", { name: INFO })).toBeNull();

    await act(async () => {
      resolveDiarization({ aligned: [], timeline: [], diarized: true });
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByRole("button", { name: CLEAR })).toBeInTheDocument());
    expect(screen.getByRole("button", { name: INFO })).toBeInTheDocument();
  });
});
