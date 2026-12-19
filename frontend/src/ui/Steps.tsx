import { t } from "../i18n";
import type { SessionSnapshot } from "../session/sessionSnapshot";
import type { DeviceState } from "./deviceState";
import type { Mode } from "./ModeToggle";
import { nextStepTarget } from "./nextStep";

interface StepsProps {
  deviceState: DeviceState;
  modelReady: boolean;
  finalizing: boolean;
  /** `isFallback` (OPFS `FallbackSink`, no folder chosen) swaps in honest "saved in the browser" wording, before AND after the stop. */
  output: SessionSnapshot["output"];
  mode: Mode;
  annotation: "idle" | "running" | "done" | "skipped";
  /** A write failure was reported in this Run: step 02 says so and nothing claims "saved". */
  saveFailed: boolean;
}

/**
 * The three-line status list by the line-in jack, adapted to `mode`. Import is
 * folder-first: the folder is chosen BEFORE the file, to avoid losing the
 * picker's user-gesture window.
 */
export function Steps({
  deviceState,
  modelReady,
  finalizing,
  output,
  mode,
  annotation,
  saveFailed,
}: StepsProps) {
  if (deviceState === "stopped") {
    return (
      <StoppedSteps
        finalizing={finalizing}
        output={output}
        isImport={mode === "import"}
        annotation={annotation}
        saveFailed={saveFailed}
      />
    );
  }
  return (
    <SetupSteps deviceState={deviceState} modelReady={modelReady} output={output} mode={mode} />
  );
}

function outputSavedLabel(output: SessionSnapshot["output"]): string {
  if (output.isFallback) return t("steps.savedFallback");
  return output.name ? t("steps.savedIn", { folder: output.name }) : t("steps.saved");
}

function StoppedSteps({
  finalizing,
  output,
  isImport,
  annotation,
  saveFailed,
}: {
  finalizing: boolean;
  output: SessionSnapshot["output"];
  isImport: boolean;
  annotation: StepsProps["annotation"];
  saveFailed: boolean;
}) {
  const savedLabel = saveFailed ? t("steps.saveFailed") : outputSavedLabel(output);
  // Step 03 reflects the annotate stage, so it never shows "Fertig ✓" while
  // diarization runs. The trailing ellipsis is this list's own typography,
  // appended here, not in the shared `annotation.detecting` key (`StoppedScreen`
  // renders that with `<RecordingDots />`).
  const step03 =
    annotation === "running"
      ? { label: `${t("annotation.detecting")} …`, done: false, active: true }
      : annotation === "done"
        ? { label: t("steps.speakersDetected"), done: true, active: false }
        : saveFailed
          ? null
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
        done={!finalizing && !saveFailed}
        active={finalizing}
      />
      {step03 && (
        <StepRow num="03" label={step03.label} done={step03.done} active={step03.active} />
      )}
    </div>
  );
}

function setupStep03Label(mode: Mode, transcribing: boolean): string {
  if (mode === "import") {
    return transcribing ? t("steps.transcribingFile") : t("steps.pickAndTranscribe");
  }
  if (mode === "meeting") {
    return transcribing ? t("steps.meetingTranscribing") : t("steps.recordMeeting");
  }
  return t("steps.recording");
}

/**
 * Import and meeting are folder-first (KTD-M6: the folder is chosen BEFORE the
 * file or start-click); their step 03 turns into the running work while
 * `importing` (for a meeting, the shared post-hoc pipeline after stop).
 */
function SetupSteps({
  deviceState,
  modelReady,
  output,
  mode,
}: {
  deviceState: DeviceState;
  modelReady: boolean;
  output: SessionSnapshot["output"];
  mode: Mode;
}) {
  // Before the model load starts, show a plain "to do" list: a ✓ on "Speicherort"
  // while the model is unloaded would read as inconsistent.
  const showStatus = deviceState !== "idle";
  const target = nextStepTarget(deviceState, mode, output);
  const folderFirst = mode === "import" || mode === "meeting";
  const transcribing = folderFirst && deviceState === "importing";
  const locationSetLabel = output.isFallback ? t("steps.locationFallback") : t("steps.locationSet");
  const locationTodoLabel = folderFirst
    ? t("steps.locationChooseFolder")
    : t("steps.locationChooseAtStart");
  return (
    <div className="steps" aria-hidden="true">
      <StepRow num="01" label={t("steps.modelLoaded")} done={showStatus && modelReady} />
      <StepRow
        num="02"
        label={showStatus && output.chosen ? locationSetLabel : locationTodoLabel}
        done={showStatus && output.chosen}
        active={target === "folder"}
      />
      <StepRow
        num="03"
        label={setupStep03Label(mode, transcribing)}
        active={transcribing || target === "file" || target === "record"}
      />
    </div>
  );
}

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
