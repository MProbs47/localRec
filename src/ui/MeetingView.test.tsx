// @vitest-environment jsdom
/**
 * U6 (R11, KTD11) — the consent sentence at the meeting-mode start button.
 * Rendered ONLY in the `ready` state (folder set), same key and same
 * reasoning as `RecordSetupView.test.tsx`.
 */
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { setLocale } from "../i18n/locale";
import type { SessionSnapshot } from "../session/sessionController";
import { MeetingView } from "./MeetingView";

afterEach(() => {
  cleanup();
  setLocale("de");
});

/** Plan 009b, U6: the chosen-storage-target object `MeetingView` reads instead of the old flat `hasOutputTarget`/`sinkIsFallback` props. */
function output(chosen: boolean, isFallback = false): SessionSnapshot["output"] {
  return { chosen, name: null, isFallback };
}

describe("MeetingView — consent note (U6)", () => {
  it("shows the consent sentence once a folder is set (ready state)", () => {
    const { getByText } = render(
      <MeetingView output={output(true)} onChooseFolder={() => {}} hint={null} />,
    );
    expect(
      getByText(
        "Mit dem Start bestätigst du: Alle Teilnehmenden wissen von der Aufnahme und sind einverstanden.",
      ),
    ).not.toBeNull();
  });

  it("does NOT show the consent sentence while no folder is set (needs-folder state)", () => {
    const { queryByText } = render(
      <MeetingView output={output(false)} onChooseFolder={() => {}} hint={null} />,
    );
    expect(queryByText(/Alle Teilnehmenden wissen von der Aufnahme/)).toBeNull();
  });

  it("shows the Italian sentence when the locale is Italian", () => {
    setLocale("it");
    const { getByText } = render(
      <MeetingView output={output(true)} onChooseFolder={() => {}} hint={null} />,
    );
    expect(
      getByText(
        "Con l'avvio confermi: tutti i partecipanti sono al corrente della registrazione e sono d'accordo.",
      ),
    ).not.toBeNull();
  });
});

describe("MeetingView — Firefox/Safari fallback-honesty fix", () => {
  it("shows the fallback note when sinkIsFallback is true, alongside the usual aside", () => {
    const { getByText } = render(
      <MeetingView output={output(true, true)} onChooseFolder={() => {}} hint={null} />,
    );
    expect(
      getByText(
        "Kein direkter Ordner-Zugriff in diesem Browser — die Dateien gibt es am Ende als Download.",
      ),
    ).not.toBeNull();
    // The headphones aside is unrelated and still renders alongside it.
    expect(getByText(/Kopfhörer empfohlen/)).not.toBeNull();
  });

  it("does not show the fallback note when sinkIsFallback is false (default)", () => {
    const { queryByText } = render(
      <MeetingView output={output(true)} onChooseFolder={() => {}} hint={null} />,
    );
    expect(queryByText(/keinen direkten Ordner-Zugriff/)).toBeNull();
  });
});
