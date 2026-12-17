// @vitest-environment jsdom
/**
 * U8: light smoke tests for the four `first-run`-wrapped screens extracted
 * out of the deleted `App.tsx`'s `ScreenContent`. Each screen only takes its
 * own props now, so these render/prop-gating checks are the "own testable
 * surface" the extraction is meant to buy (the recording-session aggregate
 * refactor's brief).
 */
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { problemOf } from "../diagnostics/problem";
import { DownloadingScreen, ErrorScreen, IdleScreen, ImportingScreen } from "./FirstRunScreens";

afterEach(() => {
  cleanup();
});

describe("IdleScreen", () => {
  it("shows the model-load message and fires onStartDownload on click", () => {
    const onStartDownload = vi.fn();
    const { getByRole } = render(<IdleScreen onStartDownload={onStartDownload} />);
    fireEvent.click(getByRole("button", { name: "Modell laden" }));
    expect(onStartDownload).toHaveBeenCalledTimes(1);
  });
});

describe("DownloadingScreen", () => {
  it("renders the progress bar and MB/percent label from loadProgress", () => {
    const { container, getByText } = render(<DownloadingScreen loadProgress={0.5} />);
    const progress = container.querySelector("progress");
    expect(progress?.getAttribute("value")).toBe("0.5");
    expect(getByText("750 MB / ~1500 MB · 50%")).not.toBeNull();
  });
});

describe("ImportingScreen", () => {
  it("shows the decoding label while importPhase is decoding", () => {
    const { container } = render(<ImportingScreen importPhase="decoding" importElapsedMs={5000} />);
    expect(container.textContent).toContain("Datei wird dekodiert");
    expect(container.textContent).toContain("läuft seit 0:05");
  });

  it("shows the transcribing label and the long-running reassurance past 90s", () => {
    const { container } = render(
      <ImportingScreen importPhase="transcribing" importElapsedMs={95_000} />,
    );
    expect(container.textContent).toContain("Transkription läuft");
    expect(container.querySelector(".first-run__progress-label--note")).not.toBeNull();
  });

  it("omits the reassurance line before 90s", () => {
    const { container } = render(
      <ImportingScreen importPhase="transcribing" importElapsedMs={1000} />,
    );
    expect(container.querySelector(".first-run__progress-label--note")).toBeNull();
  });
});

/**
 * Plan 009b, U3: `ErrorScreen` now takes a single `Problem`
 * (`../diagnostics/problem.ts`) instead of five separate error props. Headline
 * and message are derived from `problem.code` (word-identical to the old
 * App.tsx branches this replaces — see `ErrorScreen`'s own header comment),
 * and the code line + copy-report affordance are now UNIVERSAL (C-1),
 * not gated on "a coded failure" any more. `vitest.setup.ts` pins the locale
 * to 'de' for the whole suite, so expected strings are the German
 * `problem.*`/`error.*` table entries, read as an independent oracle.
 */
describe("ErrorScreen", () => {
  it("shows the retry button only for a MODEL_LOAD_FAILED problem", () => {
    const onStartDownload = vi.fn();
    const { queryByRole, rerender } = render(
      <ErrorScreen problem={problemOf("IMPORT_FAILED")} onStartDownload={onStartDownload} />,
    );
    expect(queryByRole("button", { name: "Erneut versuchen" })).toBeNull();

    rerender(
      <ErrorScreen problem={problemOf("MODEL_LOAD_FAILED")} onStartDownload={onStartDownload} />,
    );
    const retry = queryByRole("button", { name: "Erneut versuchen" });
    expect(retry).not.toBeNull();
    fireEvent.click(retry!);
    expect(onStartDownload).toHaveBeenCalledTimes(1);
  });
});

describe("ErrorScreen: headline/message derivation", () => {
  it("MODEL_LOAD_FAILED with no detail: headline and message both fall back to the model-load copy", () => {
    const { container } = render(
      <ErrorScreen problem={problemOf("MODEL_LOAD_FAILED")} onStartDownload={() => {}} />,
    );
    expect(container.querySelector(".first-run__message")?.textContent).toBe(
      "Modell konnte nicht geladen werden.",
    );
    expect(container.querySelector(".first-run__error-detail")?.textContent).toBe(
      "Modell konnte nicht geladen werden.",
    );
    expect(container.querySelector(".first-run__error-code")?.textContent).toBe(
      "MODEL_LOAD_FAILED",
    );
  });

  it("MODEL_LOAD_FAILED with a detail shows the detail as the message line", () => {
    const { container } = render(
      <ErrorScreen
        problem={problemOf("MODEL_LOAD_FAILED", { detail: "network error" })}
        onStartDownload={() => {}}
      />,
    );
    expect(container.querySelector(".first-run__error-detail")?.textContent).toBe("network error");
  });
});

describe("ErrorScreen: headline/message derivation", () => {
  it("IMPORT_FAILED with no detail falls back to the localized fallback line", () => {
    const { container } = render(
      <ErrorScreen problem={problemOf("IMPORT_FAILED")} onStartDownload={() => {}} />,
    );
    expect(container.querySelector(".first-run__message")?.textContent).toBe(
      "Verarbeitung fehlgeschlagen.",
    );
    expect(container.querySelector(".first-run__error-detail")?.textContent).toBe(
      "Audio konnte nicht verarbeitet werden",
    );
    expect(container.querySelector(".first-run__error-code")?.textContent).toBe("IMPORT_FAILED");
  });

  it("IMPORT_FAILED with a detail shows the detail verbatim", () => {
    const { container } = render(
      <ErrorScreen
        problem={problemOf("IMPORT_FAILED", { detail: "some raw error message" })}
        onStartDownload={() => {}}
      />,
    );
    expect(container.querySelector(".first-run__error-detail")?.textContent).toBe(
      "some raw error message",
    );
  });

  it("an AUDIO_* code gets the IMPORT_FAILED headline and its own localized one-liner as the message", () => {
    const { container } = render(
      <ErrorScreen problem={problemOf("AUDIO_DECODE_REJECTED")} onStartDownload={() => {}} />,
    );
    expect(container.querySelector(".first-run__message")?.textContent).toBe(
      "Verarbeitung fehlgeschlagen.",
    );
    expect(container.querySelector(".first-run__error-detail")?.textContent).toBe(
      "Diese Datei konnte nicht geöffnet werden, oder ihr Audio-Codec lässt sich in diesem Browser nicht dekodieren.",
    );
    expect(container.querySelector(".first-run__error-code")?.textContent).toBe(
      "AUDIO_DECODE_REJECTED",
    );
  });
});

describe("ErrorScreen: problem === null (defensive)", () => {
  it("renders an empty alert rather than crashing", () => {
    const { getByRole, container } = render(
      <ErrorScreen problem={null} onStartDownload={() => {}} />,
    );
    expect(getByRole("alert")).toBeInTheDocument();
    expect(container.querySelector(".first-run__error-code")).toBeNull();
    expect(container.querySelector(".copy-report__button")).toBeNull();
  });
});

/**
 * The copy-report affordance (`CopyReportButton`, `../diagnostics/report.ts`).
 * What matters here is that a user who cannot open DevTools can still get a
 * report OFF the machine — so the copy path is pinned down at this call
 * site. `CopyReportButton`'s own failure-fallback behavior (no Clipboard API,
 * a rejected write) is covered once, directly, in `CopyReportButton.test.tsx`
 * — not re-verified per caller.
 */
describe("ErrorScreen: the copy-report affordance", () => {
  it("is present for every problem now (not gated on a coded failure) and copies a report carrying the code", async () => {
    const writeText = vi.fn((_text: string) => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const { getByRole, findByRole } = render(
      <ErrorScreen
        problem={problemOf("AUDIO_DECODE_REJECTED", {
          detail: "localRec audio decode report\ncodecs: aac-lc=no",
        })}
        onStartDownload={() => {}}
      />,
    );

    fireEvent.click(getByRole("button", { name: "Copy error details" }));

    expect(writeText).toHaveBeenCalledTimes(1);
    const report = writeText.mock.calls[0][0] as string;
    expect(report.startsWith("localRec report")).toBe(true);
    expect(report).toContain("code: AUDIO_DECODE_REJECTED");
    expect(report).toContain("detail: localRec audio decode report\ncodecs: aac-lc=no");
    expect(await findByRole("button", { name: "Copied" })).not.toBeNull();
  });
});
