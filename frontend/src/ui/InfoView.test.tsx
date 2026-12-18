// @vitest-environment jsdom
/** `InfoView` is pure presentation; `App.test.tsx` covers the surrounding wiring. */
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "../i18n/locale";
import { InfoView } from "./InfoView";

// Pinned to German by default (`vitest.setup.ts`); a test that moves the
// locale must restore it or state leaks into the next file.
afterEach(() => {
  cleanup();
  setLocale("de");
});

describe("InfoView", () => {
  it("renders the five architecture sentences as five separate list items (count, not wording)", () => {
    const { container } = render(<InfoView onClose={vi.fn()} />);
    const list = container.querySelector("ul.info-view__list");
    expect(list).not.toBeNull();
    expect(list!.querySelectorAll("li")).toHaveLength(5);
  });

  it("renders the three guide steps as three separate list items (count, not wording)", () => {
    const { container } = render(<InfoView onClose={vi.fn()} />);
    const list = container.querySelector("ol.info-view__list");
    expect(list).not.toBeNull();
    expect(list!.querySelectorAll("li")).toHaveLength(3);
  });

  it('the "Zurück" ("back") button calls onClose', () => {
    const onClose = vi.fn();
    const { getByRole } = render(<InfoView onClose={onClose} />);
    fireEvent.click(getByRole("button", { name: "Zurück" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("InfoView", () => {
  describe("locale", () => {
    afterEach(() => setLocale("de"));

    it('setLocale("fr") renders French text (spot check)', () => {
      setLocale("fr");
      const { getByText } = render(<InfoView onClose={vi.fn()} />);
      expect(getByText("Ce qui se passe ici")).not.toBeNull();
    });
  });
});
