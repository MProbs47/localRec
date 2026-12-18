// @vitest-environment jsdom
/**
 * U2: props-only table test for `DeviceScreen`, the extracted view router
 * (formerly `App.tsx`'s view-dispatch function, now `DeviceScreen.tsx`).
 * No `vi.mock` — every branch is driven purely through props, the same
 * discipline as `RecoveryScreen.test.tsx`/`StoppedScreen.test.tsx`. Expected
 * strings/roles come from the existing `App.test.tsx` assertions and from the
 * screen components' own source (`FirstRunScreens.tsx`, `MeetingView.tsx`,
 * `RecordSetupView.tsx`, `ImportView.tsx`, `MicDeniedScreen.tsx`,
 * `RecoveryScreen.tsx`, `StoppedScreen.tsx`), never recomputed from the moved
 * `DeviceScreen` body itself.
 */
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { problemOf } from "../diagnostics/problem";
import type { EngineSnapshot } from "../engine/engine";
import { TranscriptStore } from "../output/transcriptStore";
import type { AnnotationState } from "../session/sessionController";
import type { SessionSnapshot } from "../session/sessionSnapshot";
import type { SessionRecord } from "../storage/sessionStore";
import { DeviceScreen, type DeviceScreenProps } from "./DeviceScreen";

afterEach(() => {
  cleanup();
});

function engineSnapshot(overrides: Partial<EngineSnapshot> = {}): EngineSnapshot {
  return { status: "ready", progress: 0, error: null, ...overrides };
}

/**
 * A fully-specified `SessionSnapshot` baseline. Each nested slice is
 * overridden independently — the shape the router's own `session` prop and
 * every screen it forwards to actually reads.
 */
function makeSession(
  overrides: {
    processing?: Partial<SessionSnapshot["processing"]>;
    output?: Partial<SessionSnapshot["output"]>;
    annotation?: Partial<AnnotationState>;
  } = {},
): SessionSnapshot {
  return {
    busy: false,
    phase: "idle",
    finalizing: false,
    saveFailed: false,
    processing: { phase: "decoding", ...overrides.processing },
    output: { chosen: false, name: null, isFallback: false, ...overrides.output },
    annotation: {
      status: "idle",
      aligned: null,
      canRun: false,
      speakerCount: null,
      ranges: null,
      ...overrides.annotation,
    },
  };
}

/** A fully-specified baseline — every test overrides only the fields its branch cares about. */
function baseProps(overrides: Partial<DeviceScreenProps> = {}): DeviceScreenProps {
  return {
    deviceState: "idle",
    engineSnapshot: engineSnapshot(),
    importElapsedMs: 0,
    fatalProblem: null,
    recoveryCandidate: null,
    mode: "record",
    store: new TranscriptStore(),
    session: makeSession(),
    annotationProblem: null,
    annotationElapsedMs: 0,
    language: "de",
    meetingHint: null,
    micDenied: false,
    setupHint: false,
    onStartDownload: () => {},
    onRecover: () => {},
    onDiscard: () => {},
    onAnnotate: () => {},
    onSpeakerCountChange: () => {},
    collectDownloads: undefined,
    onLanguageChange: () => {},
    onFileSelected: () => {},
    onChooseFolder: () => {},
    onRetryMic: () => {},
    onPrepareRecording: () => {},
    ...overrides,
  };
}

describe("DeviceScreen — idle", () => {
  it('renders IdleScreen and fires onStartDownload exactly once on "Modell laden" ("Load model")', () => {
    const onStartDownload = vi.fn();
    const { getByRole } = render(
      <DeviceScreen {...baseProps({ deviceState: "idle", onStartDownload })} />,
    );
    fireEvent.click(getByRole("button", { name: "Modell laden" }));
    expect(onStartDownload).toHaveBeenCalledTimes(1);
  });
});

describe("DeviceScreen — downloading", () => {
  it("renders DownloadingScreen with the engine snapshot progress", () => {
    const { container } = render(
      <DeviceScreen
        {...baseProps({
          deviceState: "downloading",
          engineSnapshot: engineSnapshot({ progress: 0.42 }),
        })}
      />,
    );
    const progress = container.querySelector("progress.first-run__progress");
    expect(progress).not.toBeNull();
    expect(progress?.getAttribute("value")).toBe("0.42");
  });
});

describe("DeviceScreen — importing", () => {
  it("renders ImportingScreen with importPhase/importElapsedMs, both observably passed through", () => {
    const { container } = render(
      <DeviceScreen
        {...baseProps({
          deviceState: "importing",
          session: makeSession({ processing: { phase: "transcribing" } }),
          importElapsedMs: 12_345,
        })}
      />,
    );
    expect(container.querySelector('.first-run[data-status="importing"]')).not.toBeNull();
    // `firstRun.transcribingLabel` (FirstRunScreens.test.tsx's own oracle for `importPhase="transcribing"`) —
    // proves `importPhase` actually reaches the screen, not just that SOME importing copy renders. Uses
    // `.textContent` (not `getByText`), same as FirstRunScreens.test.tsx: the label shares a `<p>` with
    // `RecordingDots`, so no single text node holds the label alone.
    expect(container.textContent).toContain("Transkription läuft");
    // `formatElapsedShort` floors to whole seconds (12_345ms → 12s), the same truncation
    // FirstRunScreens.test.tsx proves for 5000ms → "läuft seit 0:05" ("running for 0:05") — independently computed
    // from that documented behaviour, not from reading DeviceScreen's own render.
    expect(container.textContent).toContain("läuft seit 0:12");
  });
});

describe("DeviceScreen — error", () => {
  it("routes fatalProblem straight through to ErrorScreen — MODEL_LOAD_FAILED shows the retry button", () => {
    const { container, getByRole } = render(
      <DeviceScreen
        {...baseProps({ deviceState: "error", fatalProblem: problemOf("MODEL_LOAD_FAILED") })}
      />,
    );
    expect(container.querySelector(".first-run__message")?.textContent).toBe(
      "Modell konnte nicht geladen werden.",
    );
    expect(getByRole("button", { name: "Erneut versuchen" })).toBeTruthy();
  });

  it("an IMPORT_FAILED fatalProblem shows the import headline, no retry button", () => {
    const { container, queryByRole } = render(
      <DeviceScreen
        {...baseProps({ deviceState: "error", fatalProblem: problemOf("IMPORT_FAILED") })}
      />,
    );
    expect(container.querySelector(".first-run__message")?.textContent).toBe(
      "Verarbeitung fehlgeschlagen.",
    );
    expect(queryByRole("button", { name: "Erneut versuchen" })).toBeNull();
  });
});

describe("DeviceScreen — recovery", () => {
  const CANDIDATE: SessionRecord = {
    id: "session-1",
    status: "active",
    createdAt: 0,
    heartbeatAt: 60_000,
    lastSegmentSeq: 2,
  };

  it('fires onRecover when "Fortsetzen" ("Resume") is clicked', () => {
    const onRecover = vi.fn();
    const { getByRole } = render(
      <DeviceScreen
        {...baseProps({
          deviceState: "recovery",
          recoveryCandidate: CANDIDATE,
          onRecover,
          onDiscard: () => {},
        })}
      />,
    );
    fireEvent.click(getByRole("button", { name: "Fortsetzen" }));
    expect(onRecover).toHaveBeenCalledTimes(1);
  });

  it('fires onDiscard when "Verwerfen" ("Discard") is clicked', () => {
    const onDiscard = vi.fn();
    const { getByRole } = render(
      <DeviceScreen
        {...baseProps({
          deviceState: "recovery",
          recoveryCandidate: CANDIDATE,
          onRecover: () => {},
          onDiscard,
        })}
      />,
    );
    fireEvent.click(getByRole("button", { name: "Verwerfen" }));
    expect(onDiscard).toHaveBeenCalledTimes(1);
  });
});

describe("DeviceScreen — recording", () => {
  it("mode=meeting renders MeetingRecordingView", () => {
    const { container } = render(
      <DeviceScreen {...baseProps({ deviceState: "recording", mode: "meeting" })} />,
    );
    expect(container.querySelector('.meeting-recording[data-status="recording"]')).not.toBeNull();
  });

  it("mode=record renders LiveTranscript", () => {
    const { container } = render(
      <DeviceScreen {...baseProps({ deviceState: "recording", mode: "record" })} />,
    );
    expect(container.querySelector(".transcript")).not.toBeNull();
  });
});

describe("DeviceScreen — stopped", () => {
  it('renders StoppedScreen; canAnnotate=true shows the "Sprecher erkennen" ("Detect speakers") action', () => {
    const { getByRole } = render(
      <DeviceScreen
        {...baseProps({
          deviceState: "stopped",
          session: makeSession({ annotation: { status: "idle", canRun: true } }),
        })}
      />,
    );
    expect(getByRole("button", { name: "Sprecher erkennen" })).toBeTruthy();
  });

  it('canAnnotate=false shows no "Sprecher erkennen" action', () => {
    const { queryByRole } = render(
      <DeviceScreen
        {...baseProps({
          deviceState: "stopped",
          session: makeSession({ annotation: { status: "idle", canRun: false } }),
        })}
      />,
    );
    expect(queryByRole("button", { name: "Sprecher erkennen" })).toBeNull();
  });
});

describe("DeviceScreen — ready matrix", () => {
  it("mode=import renders ImportView", () => {
    const { container } = render(
      <DeviceScreen {...baseProps({ deviceState: "ready", mode: "import" })} />,
    );
    expect(container.querySelector(".import-view")).not.toBeNull();
  });

  it("mode=meeting renders MeetingView", () => {
    const { container } = render(
      <DeviceScreen {...baseProps({ deviceState: "ready", mode: "meeting" })} />,
    );
    expect(container.querySelector(".meeting-view")).not.toBeNull();
  });

  it("mode=record & micDenied renders MicDeniedScreen", () => {
    const { getByText } = render(
      <DeviceScreen
        {...baseProps({
          deviceState: "ready",
          mode: "record",
          micDenied: true,
          session: makeSession({ output: { chosen: true } }),
        })}
      />,
    );
    expect(getByText("Mikrofon-Zugriff abgelehnt.")).toBeTruthy();
  });

  it("mode=meeting & micDenied renders MicDeniedScreen, same as record mode (ticket #12)", () => {
    const { getByText } = render(
      <DeviceScreen
        {...baseProps({
          deviceState: "ready",
          mode: "meeting",
          micDenied: true,
          session: makeSession({ output: { chosen: true } }),
        })}
      />,
    );
    expect(getByText("Mikrofon-Zugriff abgelehnt.")).toBeTruthy();
  });
});

describe("DeviceScreen — ready matrix", () => {
  it("mode=record & !hasOutputTarget renders RecordSetupView", () => {
    const { container } = render(
      <DeviceScreen
        {...baseProps({
          deviceState: "ready",
          mode: "record",
          session: makeSession({ output: { chosen: false } }),
        })}
      />,
    );
    expect(container.querySelector('.setup-view[data-status="needs-folder"]')).not.toBeNull();
  });

  it("mode=record & hasOutputTarget & setupHint renders RecordSetupView (ready state)", () => {
    const { container } = render(
      <DeviceScreen
        {...baseProps({
          deviceState: "ready",
          mode: "record",
          session: makeSession({ output: { chosen: true } }),
          setupHint: true,
        })}
      />,
    );
    expect(container.querySelector('.setup-view[data-status="ready"]')).not.toBeNull();
  });
});

describe("DeviceScreen — ready matrix", () => {
  it("mode=record & hasOutputTarget & !setupHint renders DemoLoop + consent note + language select", () => {
    const { container, getByText } = render(
      <DeviceScreen
        {...baseProps({
          deviceState: "ready",
          mode: "record",
          session: makeSession({ output: { chosen: true } }),
          setupHint: false,
        })}
      />,
    );
    expect(container.querySelector(".screen__lines")).not.toBeNull(); // DemoLoop
    expect(
      getByText(
        "Mit dem Start bestätigst du: Alle Teilnehmenden wissen von der Aufnahme und sind einverstanden.",
      ),
    ).toBeTruthy();
    expect(container.querySelector(".language-select")).not.toBeNull();
  });

  it("order: micDenied=true AND !hasOutputTarget still renders MicDeniedScreen (mic check wins)", () => {
    const { getByText, container } = render(
      <DeviceScreen
        {...baseProps({
          deviceState: "ready",
          mode: "record",
          micDenied: true,
          session: makeSession({ output: { chosen: false } }),
        })}
      />,
    );
    expect(getByText("Mikrofon-Zugriff abgelehnt.")).toBeTruthy();
    expect(container.querySelector(".setup-view")).toBeNull();
  });
});
