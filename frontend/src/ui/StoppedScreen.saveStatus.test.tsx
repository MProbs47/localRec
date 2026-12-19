// @vitest-environment jsdom
/**
 * Ticket 97: the stopped screen says "done and saved" at the top, where the
 * user is looking, instead of only in the `aria-hidden` footer list. One live
 * element carries the save outcome: `role="status"` while saving and once
 * saved (the SAME node, so a screen reader hears the change), `role="alert"`
 * on a save failure. Below it, a quieter hint names the next step while the
 * speaker pass has not run.
 */
import "@testing-library/jest-dom/vitest";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { TranscriptStore } from "../output/transcriptStore";
import type { AnnotationState } from "../session/sessionController";
import type { SessionSnapshot } from "../session/sessionSnapshot";
import { StoppedScreen } from "./StoppedScreen";

afterEach(() => {
  cleanup();
});

const SAVING = "Wird gespeichert …";
const SAVED_IN_FOLDER = "✓ Fertig — gespeichert in «Besprechungen»";
const SAVED_FALLBACK = "✓ Fertig — Dateien hier herunterladen";
const SAVE_FAILED = "Nicht vollständig gespeichert";
const NEXT_HINT =
  "Optional: Sprecher erkennen (dauert ein paar Minuten). Oder ● für eine neue Aufnahme.";
const SAVED_CLAIM = /Fertig|gespeichert in|Dateien hier herunterladen|Im Browser gespeichert/i;

function makeSession(
  overrides: Partial<Pick<SessionSnapshot, "finalizing" | "saveFailed" | "output">> = {},
  annotation: Partial<AnnotationState> = {},
): SessionSnapshot {
  return {
    busy: false,
    phase: "finished",
    finalizing: false,
    saveFailed: false,
    processing: { phase: "decoding" },
    output: { chosen: true, name: "Besprechungen", isFallback: false },
    ...overrides,
    annotation: {
      status: "idle",
      aligned: null,
      canRun: true,
      speakerCount: null,
      ranges: null,
      ...annotation,
    },
  };
}

function screen(session: SessionSnapshot) {
  return (
    <StoppedScreen
      store={new TranscriptStore()}
      session={session}
      annotationProblem={null}
      onAnnotate={() => {}}
      onSpeakerCountChange={() => {}}
    />
  );
}

describe("StoppedScreen — save status line", () => {
  it("reads the saving text as a status while finalizing", () => {
    const { getByRole } = render(screen(makeSession({ finalizing: true })));
    expect(getByRole("status")).toHaveTextContent(SAVING);
  });

  it("turns the same status element into the saved text with the folder name", () => {
    const { getByRole, rerender } = render(screen(makeSession({ finalizing: true })));
    const line = getByRole("status");

    rerender(screen(makeSession({ finalizing: false })));

    expect(getByRole("status")).toBe(line);
    expect(line).toHaveTextContent(SAVED_IN_FOLDER);
    expect(line).not.toHaveTextContent(SAVING);
  });

  it("shows the fallback text when the files stayed in the browser", () => {
    const fallback = { chosen: true, name: null, isFallback: true };
    const { getByRole, rerender } = render(
      screen(makeSession({ finalizing: true, output: fallback })),
    );
    const line = getByRole("status");

    rerender(screen(makeSession({ finalizing: false, output: fallback })));

    expect(getByRole("status")).toBe(line);
    expect(line).toHaveTextContent(SAVED_FALLBACK);
  });

  it("raises a save failure as an alert and claims nothing was saved", () => {
    const { getByRole, queryByRole, container } = render(screen(makeSession({ saveFailed: true })));
    expect(getByRole("alert")).toHaveTextContent(SAVE_FAILED);
    expect(queryByRole("status")).toBeNull();
    expect(container.textContent).not.toMatch(SAVED_CLAIM);
  });

  it("raises a failure already known while still finalizing as an alert", () => {
    const { getByRole, queryByRole, container } = render(
      screen(makeSession({ finalizing: true, saveFailed: true })),
    );
    expect(getByRole("alert")).toHaveTextContent(SAVE_FAILED);
    expect(queryByRole("status")).toBeNull();
    expect(container.textContent).not.toContain(SAVING);
  });

  it("says done and saved without a folder name when none is known", () => {
    const { getByRole } = render(
      screen(makeSession({ output: { chosen: true, name: null, isFallback: false } })),
    );
    expect(getByRole("status")).toHaveTextContent(/^✓ Fertig — gespeichert/);
  });
});

describe("StoppedScreen — next-step hint", () => {
  it.each(["idle", "skipped"] as const)(
    "shows the hint once saved while annotation is %s",
    (status) => {
      const { getByText } = render(screen(makeSession({}, { status })));
      expect(getByText(NEXT_HINT)).toBeInTheDocument();
    },
  );

  it.each(["running", "done"] as const)("drops the hint while annotation is %s", (status) => {
    const { queryByText } = render(screen(makeSession({}, { status })));
    expect(queryByText(NEXT_HINT)).toBeNull();
  });

  it("holds the hint back when there is no speaker step to offer", () => {
    const { queryByText } = render(screen(makeSession({}, { status: "idle", canRun: false })));
    expect(queryByText(NEXT_HINT)).toBeNull();
  });

  it("holds the hint back while saving and after a save failure", () => {
    const { queryByText, rerender } = render(screen(makeSession({ finalizing: true })));
    expect(queryByText(NEXT_HINT)).toBeNull();

    rerender(screen(makeSession({ saveFailed: true })));
    expect(queryByText(NEXT_HINT)).toBeNull();
  });
});
