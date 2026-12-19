/**
 * The "Online Meeting" landing. Folder-first (KTD-M6): the later start-click
 * spends its one user gesture on `getDisplayMedia`'s picker and cannot also
 * open the folder picker, so until a folder is chosen only "choose folder"
 * is offered (the SAME handler as import). `hint` is a recoverable retry
 * message, never an error screen.
 */

import { t } from "../i18n";
import type { SessionSnapshot } from "../session/sessionSnapshot";
import { NextStepNumber, type NextStepTarget } from "./nextStep";

export function MeetingView({
  output,
  onChooseFolder,
  hint,
  languageControl,
  nextStep,
}: {
  output: SessionSnapshot["output"];
  onChooseFolder: () => void;
  hint: string | null;
  languageControl?: React.ReactNode;
  nextStep?: NextStepTarget | null;
}) {
  if (!output.chosen) {
    const cue: NextStepTarget | undefined = nextStep === "folder" ? "folder" : undefined;
    return (
      <div className="meeting-view" data-status="needs-folder">
        <p className="meeting-view__message">{t("meeting.needsFolderMessage")}</p>
        <button
          type="button"
          className="meeting-view__action"
          onClick={onChooseFolder}
          data-next-step={cue}
        >
          <NextStepNumber step={cue} />
          {t("setup.chooseFolder")}
        </button>
      </div>
    );
  }
  return (
    <div className="meeting-view" data-status="ready">
      <p className="meeting-view__message">{t("meeting.shareInstruction")}</p>
      {/* Firefox/Safari fallback-honesty fix: shown instead of trusting a
          silently-resolved OPFS fallback to read like a real chosen folder. */}
      {output.isFallback && <p className="meeting-view__aside">{t("meeting.fallbackNote")}</p>}
      <p className="meeting-view__aside">{t("meeting.aside")}</p>
      {/* R11/KTD11: same consent sentence as `RecordSetupView`, same
          reasoning — one sentence, no checkbox, no gating, rendered only in
          this `ready` state. Ordered above the language dropdown so it
          stays readable when `RecordButton` crowds the screen's bottom edge. */}
      <p className="consent-note">{t("consent.note")}</p>
      {languageControl}
      {hint && (
        <p className="meeting-view__hint" role="alert">
          {hint}
        </p>
      )}
    </div>
  );
}
