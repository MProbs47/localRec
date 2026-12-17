// @vitest-environment jsdom
/**
 * There was no error boundary anywhere, so a throw during render emptied the
 * root into a blank page (plan 011, U11). A blank page three hours into a run
 * is indistinguishable from a crashed browser and offers nothing to report.
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { createDiagnosticsJournal } from "../diagnostics/journal";
import { ErrorBoundary } from "./ErrorBoundary";

afterEach(cleanup);

function Boom({ message }: { message: string }): never {
  throw new Error(message);
}

function ReportPanel({ message }: { message: string }) {
  return <Boom message={message} />;
}

function Shell({ message }: { message: string }) {
  return (
    <main>
      <ReportPanel message={message} />
    </main>
  );
}

describe("ErrorBoundary", () => {
  it("renders its children untouched while nothing throws", () => {
    render(
      <ErrorBoundary onError={() => {}}>
        <p>the app</p>
      </ErrorBoundary>,
    );
    expect(screen.getByText("the app")).toBeInTheDocument();
  });

  it("renders a message instead of a blank page when a component throws during render", () => {
    render(
      <ErrorBoundary onError={() => {}}>
        <Boom message="cannot read properties of undefined" />
      </ErrorBoundary>,
    );

    const alert = screen.getByRole("alert");
    expect(alert).toBeInTheDocument();
    // The failure itself is on screen, not only in a console the user cannot open.
    expect(screen.getByText(/cannot read properties of undefined/)).toBeInTheDocument();
  });

  it("reports the failure with its component stack, for the log", () => {
    const onError = vi.fn();
    render(
      <ErrorBoundary onError={onError}>
        <Boom message="boom" />
      </ErrorBoundary>,
    );

    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0][0] as Error).message).toBe("boom");
    expect(onError.mock.calls[0][1]).toHaveProperty("componentStack");
  });
});

describe("ErrorBoundary", () => {
  it("offers the same copy-details affordance the error screen has", async () => {
    const writeText = vi.fn(async (_text: string) => {});
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });

    render(
      <ErrorBoundary onError={() => {}}>
        <Boom message="boom" />
      </ErrorBoundary>,
    );

    fireEvent.click(screen.getByRole("button"));
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText.mock.calls[0][0]).toContain("boom");
    await screen.findByText("Copied");

    vi.unstubAllGlobals();
  });

  /**
   * Plan 009b, U3: the fallback now reports `APP_CRASHED` with a build stamp
   * — its visible identity (C-1) and, via the copy button, the same
   * generalized report shape every other error surface produces
   * (`formatProblemReport`, `../diagnostics/report.ts`). `buildStamp` is
   * `'dev'` under vitest (no real `vite build`, see `../diagnostics/build.ts`).
   */
  it("shows APP_CRASHED and the build stamp, and the copy button stays functional", async () => {
    const writeText = vi.fn(async (_text: string) => {});
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });

    render(
      <ErrorBoundary onError={() => {}}>
        <Boom message="boom" />
      </ErrorBoundary>,
    );

    expect(screen.getByText("APP_CRASHED · dev")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button"));
    expect(writeText).toHaveBeenCalledTimes(1);
    const report = writeText.mock.calls[0][0] as string;
    expect(report).toContain("code: APP_CRASHED");
    expect(report).toContain("build: dev");
    await screen.findByText("Copied");

    vi.unstubAllGlobals();
  });
});

describe("ErrorBoundary", () => {
  it("puts the component stack into the copied report, not onto the screen", async () => {
    const writeText = vi.fn(async (_text: string) => {});
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });

    render(
      <ErrorBoundary onError={() => {}}>
        <Shell message="boom" />
      </ErrorBoundary>,
    );

    fireEvent.click(screen.getByRole("button"));
    const report = writeText.mock.calls[0][0] as string;
    expect(report).toContain("ReportPanel");
    expect(report).toContain("Shell");
    expect(screen.queryByText(/ReportPanel/)).toBeNull();
    await screen.findByText("Copied");

    // The report is pasted into a public issue: no directories, no URLs.
    expect(report).not.toContain(process.cwd());
    expect(report).not.toContain("/src/");
    expect(report).not.toContain("://");
    expect(report).toMatch(/at ReportPanel \(ErrorBoundary\.test\.tsx:\d+:\d+\)/);

    vi.unstubAllGlobals();
  });

  it("keeps the error name and message in the report and on screen exactly as before", async () => {
    const writeText = vi.fn(async (_text: string) => {});
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });

    render(
      <ErrorBoundary onError={() => {}}>
        <Shell message="boom" />
      </ErrorBoundary>,
    );

    expect(screen.getByText("Error: boom")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button"));
    expect(writeText.mock.calls[0][0] as string).toContain("Error: boom");
    await screen.findByText("Copied");

    vi.unstubAllGlobals();
  });
});

describe("ErrorBoundary: the Diagnostics Journal in the crash report", () => {
  it("ends the copied report with the journal entries", async () => {
    const writeText = vi.fn(async (_text: string) => {});
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const journal = createDiagnosticsJournal({ now: () => 0 });
    journal.append("LIVE_WINDOW_SKIPPED", "decoder busy");

    render(
      <ErrorBoundary onError={() => {}} journal={journal}>
        <Shell message="boom" />
      </ErrorBoundary>,
    );
    fireEvent.click(screen.getByRole("button"));
    await screen.findByText("Copied");

    const lines = (writeText.mock.calls[0][0] as string).split("\n");
    expect(lines.slice(-2)).toEqual([
      "--- diagnostics journal ---",
      "+0ms LIVE_WINDOW_SKIPPED decoder busy",
    ]);

    vi.unstubAllGlobals();
  });
});
