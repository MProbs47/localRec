// @vitest-environment jsdom
/**
 * U4 part b (KTD17): the visible locale switcher, a `<select>`. `afterEach`
 * resets the locale store and `localStorage`: a stray `meeting-recorder-locale`
 * entry would make the next test file start from the wrong locale.
 */
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { t } from "../i18n";
import { setLocale } from "../i18n/locale";
import { readStoredLocale } from "../i18n/localeStorage";
import { LocaleSwitch } from "./LocaleSwitch";

// Kept in sync by hand with `localeStorage.ts`: only a direct
// `localStorage.getItem` proves the choice lands in storage (KTD17).
const STORAGE_KEY = "meeting-recorder-locale";

afterEach(() => {
  cleanup();
  setLocale("de");
  localStorage.removeItem(STORAGE_KEY);
});

describe("LocaleSwitch", () => {
  it("shows the active locale's flag and preselects it in the dropdown", () => {
    const { getByRole, container } = render(<LocaleSwitch />);
    expect(getByRole("combobox")).toHaveValue("de");
    expect(container.querySelector("svg")).not.toBeNull();
  });

  it("the flag is decorative — hidden from assistive technology, the dropdown carries the name", () => {
    const { container } = render(<LocaleSwitch />);
    expect(container.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
  });

  it("offers all five languages as two-letter codes in one open list", () => {
    const { getAllByRole } = render(<LocaleSwitch />);
    expect(getAllByRole("option").map((option) => (option as HTMLOptionElement).value)).toEqual([
      "de",
      "en",
      "it",
      "fr",
      "es",
    ]);
    expect(getAllByRole("option").map((option) => option.textContent)).toEqual([
      "DE",
      "EN",
      "IT",
      "FR",
      "ES",
    ]);
  });
});

describe("LocaleSwitch", () => {
  it("any language is ONE selection away — no cycling through the ones in between", () => {
    const { getByRole } = render(<LocaleSwitch />);
    fireEvent.change(getByRole("combobox"), { target: { value: "es" } });
    expect(getByRole("combobox")).toHaveValue("es");
    expect(t("record.startLabel")).toBe("Iniciar grabación");
  });

  it("switching the locale changes t() output (spot check)", () => {
    const { getByRole } = render(<LocaleSwitch />);
    expect(t("record.startLabel")).toBe("Aufnahme starten");
    fireEvent.change(getByRole("combobox"), { target: { value: "en" } });
    expect(t("record.startLabel")).toBe("Start recording");
  });

  it("persists the choice to localStorage; the next start reads it back", () => {
    const { getByRole } = render(<LocaleSwitch />);
    fireEvent.change(getByRole("combobox"), { target: { value: "en" } });
    expect(localStorage.getItem(STORAGE_KEY)).toBe("en");
    // A fresh read must surface exactly this, ahead of `navigator.language`.
    expect(readStoredLocale()).toBe("en");
  });

  it("a thrown localStorage read never blocks startup — readStoredLocale() falls back to null instead of throwing", () => {
    const spy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked (private mode)");
    });
    expect(() => readStoredLocale()).not.toThrow();
    expect(readStoredLocale()).toBeNull();
    spy.mockRestore();
  });
});

describe("LocaleSwitch", () => {
  it("a thrown localStorage write never blocks a selection — the locale still switches", () => {
    const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked (private mode)");
    });
    const { getByRole } = render(<LocaleSwitch />);
    expect(() =>
      fireEvent.change(getByRole("combobox"), { target: { value: "en" } }),
    ).not.toThrow();
    expect(getByRole("combobox")).toHaveValue("en"); // the switch itself still happened
    spy.mockRestore();
  });

  it("an unknown/garbage stored value falls back to null (browser default wins) without throwing", () => {
    localStorage.setItem(STORAGE_KEY, "xx-not-a-supported-locale");
    expect(() => readStoredLocale()).not.toThrow();
    expect(readStoredLocale()).toBeNull();
  });

  it("the dropdown names what it selects — the UI language, not the recording language (KTD14)", () => {
    const { getByRole } = render(<LocaleSwitch />);
    expect(getByRole("combobox").getAttribute("aria-label")).toBe("Sprache der Oberfläche");
  });
});
