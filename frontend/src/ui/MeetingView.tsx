/**
 * The "Online Meeting" landing screen. Folder-first (KTD-M6): until an
 * output folder is chosen it offers only "Ordner wählen" ("choose folder")
 * — its own gesture, the SAME handler the import path uses — because the
 * later start-click spends its one user gesture on `getDisplayMedia`'s
 * picker and can't also open the folder picker. Once the folder is set, it
 * shows the one-sentence share instruction (plus a headphones/echo aside),
 * and the RecordButton (App's `startMeeting`) does the capture. `hint`
 * surfaces a recoverable retry message without ever becoming an error screen.
 */

import { t } from "../i18n";
import type { SessionSnapshot } from "../session/sessionController";

export function MeetingView({
  output,
  onChooseFolder,
  hint,
  languageControl,
}: {
  /**
   * The chosen storage target (`SessionSnapshot.output`) — `output.chosen`
   * gates the folder-first step (KTD-M6), `output.isFallback` is the
   * Firefox/Safari fallback-honesty fix, same meaning as
   * `RecordSetupView.tsx`'s prop doc.
   */
  output: SessionSnapshot["output"];
  onChooseFolder: () => void;
  hint: string | null;
  /** The shared transcription-language dropdown (`LanguageSelect`, owned by App) — rendered once the folder is set. */
  languageControl?: React.ReactNode;
}) {
  if (!output.chosen) {
    return (
      <div className="meeting-view" data-status="needs-folder">
        <p className="meeting-view__message">{t("meeting.needsFolderMessage")}</p>
        <button type="button" className="meeting-view__action" onClick={onChooseFolder}>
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
