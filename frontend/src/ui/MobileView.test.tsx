// @vitest-environment jsdom
/**
 * Binding (owner decision 2026-07-26): this view has NO interaction; a
 * `<button>` here means a phone ends up inside `App`. The wordmark and
 * subtitles are the REUSED `header.subtitle*` strings, and the info dialog's
 * sentences are NOT here. Geometry lives in `mobile.css`; jsdom has no layout.
 * `stubMatchMedia(true)` renders the typing loop's full text without timers.
 */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setLocale } from "../i18n/locale";
import { de } from "../i18n/strings.de";
import { MobileView } from "./MobileView";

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
  stubMatchMedia(true); // reduced motion on — full demo text, no timer
  setLocale("de");
});

afterEach(cleanup);

describe("MobileView", () => {
  it("offers not a single interaction — no button, no link, no input field", () => {
    const { container } = render(<MobileView />);

    expect(container.querySelectorAll("button")).toHaveLength(0);
    expect(container.querySelectorAll("a")).toHaveLength(0);
    expect(container.querySelectorAll("input, select, textarea")).toHaveLength(0);
    expect(container.querySelectorAll('[tabindex], [role="button"]')).toHaveLength(0);
  });

  it("says where the tool runs", () => {
    render(<MobileView />);

    expect(screen.getByText(de["mobile.runsOnDesktopLabel"])).toBeInTheDocument();
    expect(screen.getByText(de["mobile.runsOnDesktopBody"])).toBeInTheDocument();
  });

  it("carries the device wordmark and its two subtitle lines, verbatim", () => {
    const { container } = render(<MobileView />);

    expect(container.querySelector("h1")?.textContent).toBe(
      `${de["header.brandLocal"]}${de["header.brandRec"]}`,
    );
    expect(screen.getByText(de["header.subtitleTagline"])).toBeInTheDocument();
    expect(screen.getByText(de["header.subtitleFlightMode"])).toBeInTheDocument();
  });

  it("shows its own two facts — and no sentence from the info dialog", () => {
    render(<MobileView />);

    expect(screen.getByText(de["mobile.fact1"])).toBeInTheDocument();
    expect(screen.getByText(de["mobile.fact2"])).toBeInTheDocument();

    // Those three sentences are written from inside the running app and are
    // untrue on a page that records nothing and knows no folder.
    for (const key of ["info.what1", "info.what3", "info.what4"] as const) {
      expect(screen.queryByText(de[key])).not.toBeInTheDocument();
    }
  });
});
