import { t } from "../i18n";
import type { SessionSnapshot } from "../session/sessionController";
import type { DeviceState } from "./deviceState";
import type { Mode } from "./ModeToggle";

interface StepsProps {
  deviceState: DeviceState;
  modelReady: boolean;
  finalizing: boolean;
  /**
   * The chosen storage target — same shape as `ImportView`/`MeetingView`/
   * `RecordSetupView`'s `output` prop. `output.chosen` gates the
   * "Speicherort" ("storage location") step (done/active). `output.isFallback`
   * is true once the active sink resolved to the OPFS `FallbackSink` — no
   * folder was actually chosen — and swaps the step wording for an honest
   * "im Browser gespeichert" ("saved in the browser") variant, before AND
   * after the stop.
   */
  output: SessionSnapshot["output"];
  /** Which landing mode the checklist should describe — record vs. import share the same visual language but different step labels. */
  mode: Mode;
  /** The annotate-stage status, so step 03 doesn't show "Fertig ✓" ("done") while diarization is still running. */
  annotation: "idle" | "running" | "done" | "skipped";
}

/**
 * The three-line status list by the line-in jack. Carries checklists that
 * share the same visual language but adapt to the active `mode`: record
 * setup shows «Modell geladen · Speicherort · Aufnahme» ("model loaded ·
 * storage location · recording"), import setup shows «Modell geladen ·
 * Speicherort · Datei transkribieren» ("model loaded · storage location ·
 * transcribe file") (folder is chosen BEFORE the file, to avoid losing the
 * picker's user-gesture window), and once stopped the headline reflects how
 * we got here, then «wird gespeichert» ("saving") / «gespeichert in
 * «Ordner» · fertig» ("saved in «folder» · done").
 */
export function Steps({
  deviceState,
  modelReady,
  finalizing,
  output,
  mode,
  annotation,
}: StepsProps) {
  const isImport = mode === "import";

  if (deviceState === "stopped") {
    const savedLabel = output.isFallback
      ? t("steps.savedFallback")
      : output.name
        ? t("steps.savedIn", { folder: output.name })
        : t("steps.saved");
    // Step 03 reflects the annotate stage so it never shows "Fertig ✓" ("done")
    // while diarization is still running.
    // The trailing ellipsis is this list's own in-progress typography (see
    // `steps.saving`/`steps.transcribingFile`), not part of the sentence —
    // so it's appended here instead of living in the shared
    // `annotation.detecting` key, which `StoppedScreen` renders with
    // animated `<RecordingDots />` instead. One key, each site's own decoration.
    const step03 =
      annotation === "running"
        ? { label: `${t("annotation.detecting")} …`, done: false, active: true }
        : annotation === "done"
          ? { label: t("steps.speakersDetected"), done: true, active: false }
          : { label: t("steps.finishedSaved"), done: !finalizing, active: false };
    return (
      <div className="steps" aria-hidden="true">
        <StepRow
          num="01"
          label={isImport ? t("steps.transcriptionDone") : t("steps.recordingStopped")}
          done
        />
        <StepRow
          num="02"
          label={finalizing ? t("steps.saving") : savedLabel}
          done={!finalizing}
          active={finalizing}
        />
        <StepRow num="03" label={step03.label} done={step03.done} active={step03.active} />
      </div>
    );
  }

  // Before the model load is even started, show a plain "to do" list — no
  // checks, no active marker: a ✓ on "Speicherort" ("storage location")
  // while the model is still unloaded would read as inconsistent on the
  // very first screen.
  const showStatus = deviceState !== "idle";
  const ready = deviceState === "ready";
  // The shared "Speicherort" ("storage location") step-02 label, swapped for
  // honest fallback wording instead of the folder-implying default.
  const locationSetLabel = output.isFallback ? t("steps.locationFallback") : t("steps.locationSet");

  if (isImport) {
    // Import setup + progress: folder is chosen BEFORE the file, and step 03
    // turns into the running transcription while `importing`.
    const transcribing = deviceState === "importing";
    return (
      <div className="steps" aria-hidden="true">
        <StepRow num="01" label={t("steps.modelLoaded")} done={showStatus && modelReady} />
        <StepRow
          num="02"
          label={showStatus && output.chosen ? locationSetLabel : t("steps.locationChooseFolder")}
          done={showStatus && output.chosen}
          active={ready && !output.chosen}
        />
        <StepRow
          num="03"
          label={transcribing ? t("steps.transcribingFile") : t("steps.pickAndTranscribe")}
          active={transcribing || (ready && output.chosen)}
        />
      </div>
    );
  }

  if (mode === "meeting") {
    // Meeting setup: folder-first like import (KTD-M6), then the start-click
    // captures mic + system audio. After stop, the recording runs through the
    // shared post-hoc pipeline (`deviceState === 'importing'`) — step 03
    // shows that work.
    const transcribing = deviceState === "importing";
    return (
      <div className="steps" aria-hidden="true">
        <StepRow num="01" label={t("steps.modelLoaded")} done={showStatus && modelReady} />
        <StepRow
          num="02"
          label={showStatus && output.chosen ? locationSetLabel : t("steps.locationChooseFolder")}
          done={showStatus && output.chosen}
          active={ready && !output.chosen}
        />
        <StepRow
          num="03"
          label={transcribing ? t("steps.meetingTranscribing") : t("steps.recordMeeting")}
          active={transcribing || (ready && output.chosen)}
        />
      </div>
    );
  }

  return (
    <div className="steps" aria-hidden="true">
      <StepRow num="01" label={t("steps.modelLoaded")} done={showStatus && modelReady} />
      <StepRow
        num="02"
        label={showStatus && output.chosen ? locationSetLabel : t("steps.locationChooseAtStart")}
        done={showStatus && output.chosen}
        active={ready && !output.chosen}
      />
      <StepRow num="03" label={t("steps.recording")} active={ready && output.chosen} />
    </div>
  );
}

/** One line of the status list: a number (or an active square marker) + label + optional ✓. */
function StepRow({
  num,
  label,
  done = false,
  active = false,
}: {
  num: string;
  label: string;
  done?: boolean;
  active?: boolean;
}) {
  return (
    <div className="step">
      {active ? <span className="step__marker" /> : <span className="step__num">{num}</span>}
      <span>{label}</span>
      <span className="step__check">{done ? "✓" : ""}</span>
    </div>
  );
}
