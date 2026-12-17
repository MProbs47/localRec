// @vitest-environment jsdom
/**
 * Regression: `demoLines` was memoised with empty deps and froze on the
 * first-mount locale. `stubMatchMedia(true)` (reduced motion) renders the full
 * text at once, with no timer.
 */
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setLocale } from "../i18n/locale";
import { DemoLoop } from "./DemoLoop";

function stubMatchMedia(matches: boolean) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => true,
    }),
  });
}

beforeEach(() => {
  stubMatchMedia(true); // reduced motion on — full text renders immediately, no timer
});

afterEach(() => {
  cleanup();
  setLocale("de"); // restore the suite-wide German-locale pin — don't leak the locale into other test files
});

describe("DemoLoop follows a locale switch", () => {
  it("re-renders the demo lines in the newly active locale", () => {
    const { container } = render(<DemoLoop />);
    expect(container.textContent).toContain("KEINE DATEN VERLASSEN DEIN GERÄT.");

    act(() => setLocale("fr"));

    expect(container.textContent).toContain("AUCUNE DONNÉE NE QUITTE JAMAIS TON APPAREIL.");
    expect(container.textContent).not.toContain("KEINE DATEN VERLASSEN DEIN GERÄT.");
  });
});
