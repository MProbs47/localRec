// @vitest-environment jsdom
/** Ticket 86: «Abschnitt x von N» ("Section x of N") on the import screen, no bar. */
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ImportingScreen } from "./FirstRunScreens";

afterEach(() => {
  cleanup();
});

describe("ImportingScreen — Range progress", () => {
  it("shows the completed Ranges of N while transcribing, without a progress bar", () => {
    const { container } = render(
      <ImportingScreen
        importPhase="transcribing"
        importElapsedMs={1000}
        ranges={{ done: 2, total: 5 }}
      />,
    );

    expect(container.textContent).toContain("Abschnitt 2 von 5");
    expect(container.querySelector("progress")).toBeNull();
  });

  it("shows no range line until the count is known", () => {
    const { container, rerender } = render(
      <ImportingScreen importPhase="transcribing" importElapsedMs={1000} ranges={null} />,
    );
    expect(container.textContent).not.toContain("Abschnitt");

    rerender(
      <ImportingScreen
        importPhase="transcribing"
        importElapsedMs={1000}
        ranges={{ done: 0, total: 0 }}
      />,
    );
    expect(container.textContent).not.toContain("Abschnitt");
  });
});
