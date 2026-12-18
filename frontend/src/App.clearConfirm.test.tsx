// @vitest-environment jsdom
/** App wiring: "Löschen & neu laden" ("clear with refresh") asks once more when the finished
 * result lives only in browser storage (Firefox/Safari fallback sink), and its visible hint
 * tells the truth per storage kind. */

import "@testing-library/jest-dom/vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  deleteFallbackArtifactsMock,
  deviceState,
  flush,
  latestCoordinator,
  latestSessionStore,
  reachReady,
  setUpAppHarness,
  tearDownAppHarness,
} from "./App.main.harness";
import { t } from "./i18n";

vi.mock("./engine/engine", () => import("./App.main.fakes.harness"));
vi.mock("./audio/liveCapture", () => import("./App.main.fakes.harness"));
vi.mock("./session/recordingCoordinator", () => import("./App.main.fakes.harness"));
vi.mock("./storage/sessionStore", () => import("./App.main.fakes.harness"));
vi.mock("./storage/recovery", () => import("./App.main.fakes.harness"));
vi.mock("./runtime/wakeLock", () => import("./App.main.fakes.harness"));
vi.mock("./output/fileSink", () => import("./App.main.fakes.harness"));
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

const CLEAR = "Löschen & neu laden";
const CONFIRM = "Wirklich löschen?";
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

/** Records and stops once. With `fallback`, the coordinator retains the OPFS `FallbackSink`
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
  fireEvent.click(screen.getByRole("button", { name: "Aufnahme stoppen" }));
  await waitFor(() => expect(deviceState()).toBe("stopped"));
}

describe("clear with refresh: a result kept only in browser storage needs a second click", () => {
  it("a single click neither wipes nor reloads — the same button asks visibly instead", async () => {
    await reachStopped(true);

    fireEvent.click(screen.getByRole("button", { name: CLEAR }));
    await flush();

    expect(screen.getByRole("button", { name: CONFIRM })).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(reloadMock).not.toHaveBeenCalled();
    expect(latestSessionStore().deleteAllSessions).not.toHaveBeenCalled();
    expect(deleteFallbackArtifactsMock).not.toHaveBeenCalled();
  });

  it("the second click on the confirming button wipes and reloads", async () => {
    await reachStopped(true);

    fireEvent.click(screen.getByRole("button", { name: CLEAR }));
    fireEvent.click(await waitFor(() => screen.getByRole("button", { name: CONFIRM })));

    await waitFor(() => expect(reloadMock).toHaveBeenCalledTimes(1));
    expect(latestSessionStore().deleteAllSessions).toHaveBeenCalledTimes(1);
    expect(deleteFallbackArtifactsMock).toHaveBeenCalledTimes(1);
  });

  it("the visible hint is the browser-storage one and nothing claims a chosen folder", async () => {
    await reachStopped(true);

    const hint = t("clear.withRefreshHintFallback");
    expect(typeof hint).toBe("string");
    expect(screen.getByText(hint)).toBeVisible();
    expect(document.body.textContent).not.toMatch(FOLDER_CLAIM);
    for (const el of document.querySelectorAll("[title]")) {
      expect(el.getAttribute("title")).not.toMatch(FOLDER_CLAIM);
    }
  });
});

describe("clear with refresh: with a chosen folder it stays one click", () => {
  it("shows the folder hint as visible text and one click reloads", async () => {
    await reachStopped(false);

    expect(screen.getByText(t("clear.withRefreshHint"))).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: CLEAR }));
    await waitFor(() => expect(reloadMock).toHaveBeenCalledTimes(1));
  });
});
