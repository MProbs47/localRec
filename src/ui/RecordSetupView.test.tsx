// @vitest-environment jsdom
/**
 * U6 (R11, KTD11) — the consent sentence at the record-mode start button.
 * Rendered ONLY in the `ready` state (folder set, red button unlocked) —
 * `App.test.tsx`'s "record mode setup order (hardware test 01, finding 1)"
 * test already proves the start button itself still fires on a single
 * click with no intermediate step, so that regression lock lives there, not
 * here (see this unit's return-report for the exact test name).
 */
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { RecordSetupView } from "./RecordSetupView";
import { setLocale } from "../i18n/locale";
import type { SessionSnapshot } from "../session/sessionController";

afterEach(() => {
  cleanup();
  setLocale("de");
});

/** Plan 009b, U6: the chosen-storage-target object `RecordSetupView` reads instead of the old flat `hasOutputTarget`/`outputName`/`sinkIsFallback` props. */
function output(
  chosen: boolean,
  name: string | null = null,
  isFallback = false,
): SessionSnapshot["output"] {
  return { chosen, name, isFallback };
}

describe("RecordSetupView — consent note (U6)", () => {
  it("shows the consent sentence once a folder is set (ready state)", () => {
    const { getByText } = render(
      <RecordSetupView output={output(true, "Testordner")} onChooseFolder={() => {}} />,
    );
    expect(
      getByText(
        "Mit dem Start bestätigst du: Alle Teilnehmenden wissen von der Aufnahme und sind einverstanden.",
      ),
    ).not.toBeNull();
  });

  it("does NOT show the consent sentence while no folder is set (needs-folder state)", () => {
    const { queryByText } = render(
      <RecordSetupView output={output(false)} onChooseFolder={() => {}} />,
    );
    expect(queryByText(/Alle Teilnehmenden wissen von der Aufnahme/)).toBeNull();
  });

  it("shows the Italian sentence when the locale is Italian", () => {
    setLocale("it");
    const { getByText } = render(
      <RecordSetupView output={output(true, "Testordner")} onChooseFolder={() => {}} />,
    );
    expect(
      getByText(
        "Con l'avvio confermi: tutti i partecipanti sono al corrente della registrazione e sono d'accordo.",
      ),
    ).not.toBeNull();
  });
});

describe("RecordSetupView — Firefox/Safari fallback-honesty fix", () => {
  it('shows the honest fallback note instead of "Speicherort gewählt" ("storage location chosen") when sinkIsFallback is true', () => {
    const { getByText, queryByText } = render(
      <RecordSetupView output={output(true, null, true)} onChooseFolder={() => {}} />,
    );
    expect(
      getByText(
        "Kein direkter Ordner-Zugriff in diesem Browser — die Dateien gibt es am Ende als Download. Mikrofon freigegeben.",
      ),
    ).not.toBeNull();
    expect(queryByText("Speicherort gewählt. Mikrofon freigegeben.")).toBeNull();
  });

  it('keeps the pre-existing "Speicherort gewählt" ("storage location chosen") default when sinkIsFallback is false (default)', () => {
    const { getByText } = render(
      <RecordSetupView output={output(true)} onChooseFolder={() => {}} />,
    );
    expect(getByText("Speicherort gewählt. Mikrofon freigegeben.")).not.toBeNull();
  });

  it("prefers the fallback note over a folder name if both were somehow set", () => {
    const { getByText, queryByText } = render(
      <RecordSetupView output={output(true, "Testordner", true)} onChooseFolder={() => {}} />,
    );
    expect(queryByText(/Speicherort: Testordner/)).toBeNull();
    expect(getByText(/direkter Ordner-Zugriff/)).not.toBeNull();
  });
});
