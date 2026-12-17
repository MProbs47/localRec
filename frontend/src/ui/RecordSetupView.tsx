/**
 * The record-mode setup screen — folder-and-microphone FIRST, start second,
 * so the red button does nothing but START, instantly, with no dialog in the
 * way. The note about what gets written sits BESIDE the button, not under
 * it: the record button overlaps the screen's bottom edge, so a full-width
 * line there is half-hidden behind it.
 *
 * Deliberately the SAME two-state shape and screen language as `MeetingView`
 * and `ImportView`; reuses their `.meeting-view` styling so all three
 * landings read as one device.
 */

import { t } from "../i18n";
import type { SessionSnapshot } from "../session/sessionController";

export function RecordSetupView({
  output,
  onChooseFolder,
  languageControl,
}: {
  /**
   * The chosen storage target. `output.chosen` gates the folder-first setup
   * step. `output.isFallback` is true once the active sink resolved to the
   * OPFS `FallbackSink` — no folder picker was ever shown, so `output.name`
   * is `null` for a reason other than a genuine gap. When true, the "ready"
   * note below must NOT read like a folder was chosen.
   */
  output: SessionSnapshot["output"];
  onChooseFolder: () => void;
  /** The shared transcription-language dropdown (`LanguageSelect`, owned by App) — rendered once the folder is set. */
  languageControl?: React.ReactNode;
}) {
  if (!output.chosen) {
    return (
      <div className="setup-view" data-status="needs-folder">
        <p className="setup-view__message">{t("setup.micFolderMessage")}</p>
        <div className="setup-view__row">
          <button type="button" className="setup-view__action" onClick={onChooseFolder}>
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
