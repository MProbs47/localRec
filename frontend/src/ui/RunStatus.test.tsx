// @vitest-environment jsdom
/**
 * KTD15's whole test, stated as R19 states it: can a run-scoped problem be
 * shown WITHOUT ending the run? Everything asserted here is that one line's
 * contract — it appears, it carries its code, it is dismissible, and a
 * dismissal hides one message rather than the channel.
 *
 * Plan 009b, U3: `RunStatus` now takes a `Problem` (`../diagnostics/problem.ts`)
 * instead of the bespoke `RunProblem`, and derives its copy from
 * `t('problem.' + code)` itself — `vitest.setup.ts` pins the locale to 'de'
 * for the whole suite, so the expected strings below are the German
 * `problem.*` table entries (`src/i18n/strings.de.ts`), read as an
 * independent oracle rather than recomputed from the component.
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { problemOf } from "../diagnostics/problem";
import { RunStatus } from "./RunStatus";

afterEach(cleanup);

describe("RunStatus", () => {
  it("renders nothing at all when there is no problem", () => {
    const { container } = render(<RunStatus problem={null} onDismiss={() => {}} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("shows the problem alongside whatever else is on screen, not instead of it", () => {
    render(
      <>
        <p>the transcript so far</p>
        <RunStatus problem={problemOf("AUDIO_WRITE_FAILED")} onDismiss={() => {}} />
      </>,
    );

    expect(
      screen.getByText("Achtung: Audio wird gerade nicht mehr gespeichert."),
    ).toBeInTheDocument();
    // The run's own screen is untouched — this is an addition, not a takeover.
    expect(screen.getByText("the transcript so far")).toBeInTheDocument();
  });

  it("announces itself politely rather than interrupting", () => {
    render(
      <RunStatus
        problem={problemOf("RANGE_FAILED", { context: { count: 3, total: 24 } })}
        onDismiss={() => {}}
      />,
    );
    const status = screen.getByRole("status");
    expect(status).toHaveAttribute("aria-live", "polite");
  });

  it("is dismissible", () => {
    const onDismiss = vi.fn();
    render(<RunStatus problem={problemOf("MIC_SILENT")} onDismiss={onDismiss} />);

    fireEvent.click(screen.getByRole("button", { name: "Meldung schliessen" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});

describe("RunStatus", () => {
  it("shows a second problem after the first was dismissed", () => {
    const { rerender } = render(
      <RunStatus problem={problemOf("MIC_SILENT")} onDismiss={() => {}} />,
    );
    expect(
      screen.getByText(
        "Kein Signal vom Mikrofon — nur die Gegenseite wird aufgezeichnet. Aufnahme läuft weiter. Prüfe das Eingabegerät (Bluetooth-Headsets schalten beim Call gern um) und starte sonst neu.",
      ),
    ).toBeInTheDocument();

    // Dismissal is the caller clearing the problem — the line goes away.
    rerender(<RunStatus problem={null} onDismiss={() => {}} />);
    expect(screen.queryByText(/Kein Signal vom Mikrofon/)).not.toBeInTheDocument();

    // And the next problem shows: dismissing hid ONE message, not the channel.
    rerender(<RunStatus problem={problemOf("ANNOTATION_BUSY")} onDismiss={() => {}} />);
    expect(
      screen.getByText(
        "Die Sprechererkennung läuft bereits — ein zweiter Durchgang gleichzeitig ist nicht möglich.",
      ),
    ).toBeInTheDocument();
  });

  it("interpolates context into the translated message", () => {
    render(
      <RunStatus
        problem={problemOf("RANGE_FAILED", { context: { count: 3, total: 24 } })}
        onDismiss={() => {}}
      />,
    );
    expect(
      screen.getByText(
        "3 von 24 Abschnitten konnten nicht gelesen werden — der Lauf ist weitergelaufen, die Lücken sind im Transkript markiert.",
      ),
    ).toBeInTheDocument();
  });
});

describe("RunStatus", () => {
  it("shows the raw code alongside the translated message", () => {
    render(<RunStatus problem={problemOf("MIC_SILENT")} onDismiss={() => {}} />);
    expect(document.querySelector(".run-status__code")?.textContent).toBe("MIC_SILENT");
    // Outside the pinned `.run-status__message` node — App.test.tsx compares
    // that node's textContent word-for-word against the translated copy alone.
    expect(document.querySelector(".run-status__message")?.textContent).not.toContain("MIC_SILENT");
  });

  it("offers the copy-report affordance for a degraded problem", () => {
    render(<RunStatus problem={problemOf("AUDIO_WRITE_FAILED")} onDismiss={() => {}} />);
    expect(screen.getByRole("button", { name: "Copy error details" })).toBeInTheDocument();
  });

  it("offers no copy-report affordance for a notice", () => {
    render(<RunStatus problem={problemOf("MIC_SILENT")} onDismiss={() => {}} />);
    expect(screen.queryByRole("button", { name: "Copy error details" })).toBeNull();
  });
});
