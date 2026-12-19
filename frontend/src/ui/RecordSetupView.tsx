/**
 * Folder-and-microphone FIRST, start second, so the red button only STARTS.
 * The note sits BESIDE the button: the record button overlaps the screen's
 * bottom edge and would half-hide a full-width line. Same two-state shape as
 * `MeetingView`/`ImportView`, reusing their `.meeting-view` styling.
 */

import { t } from "../i18n";
import type { SessionSnapshot } from "../session/sessionSnapshot";
import { NextStepNumber, type NextStepTarget } from "./nextStep";

export function RecordSetupView({
  output,
  onChooseFolder,
  languageControl,
  nextStep,
}: {
  /** `isFallback`: the OPFS `FallbackSink` resolved and no picker was shown, so the "ready" note must NOT read like a folder was chosen. */
  output: SessionSnapshot["output"];
  onChooseFolder: () => void;
  languageControl?: React.ReactNode;
  nextStep?: NextStepTarget | null;
}) {
  if (!output.chosen) {
    const cue: NextStepTarget | undefined = nextStep === "folder" ? "folder" : undefined;
    return (
      <div className="setup-view" data-status="needs-folder">
        <p className="setup-view__message">{t("setup.micFolderMessage")}</p>
        <div className="setup-view__row">
          <button
            type="button"
            className="setup-view__action"
            onClick={onChooseFolder}
            data-next-step={cue}
          >
            <NextStepNumber step={cue} />
            {t("setup.chooseLocation")}
          </button>
          <p className="setup-view__note">{t("setup.writeNote")}</p>
        </div>
      </div>
    );
  }
  return (
    <div className="setup-view" data-status="ready">
      <p className="setup-view__message">{t("setup.readyMessage")}</p>
      {/* `--wide`: the fallback sentence is longer than the short receipt line
          the default cap was tuned for — scoped to this case only so it
          doesn't wrap into the fixed-height `.screen` box. */}
      <p
        className={
          output.isFallback ? "setup-view__note setup-view__note--wide" : "setup-view__note"
        }
      >
        {output.isFallback
          ? t("setup.readyNoteFallback")
          : output.name
            ? t("setup.readyNoteWithFolder", { folder: output.name })
            : t("setup.readyNoteDefault")}
      </p>
      {/* R11/KTD11: one sentence, no checkbox, no gating — the sentence IS the
          measure. Rendered ONLY in the `ready` state; placed above the
          language dropdown, not last, since `RecordButton` punches through
          the screen's bottom edge and the consent sentence must stay
          readable even with the dropdown's edge grazed. */}
      <p className="consent-note">{t("consent.note")}</p>
      {languageControl}
    </div>
  );
}
