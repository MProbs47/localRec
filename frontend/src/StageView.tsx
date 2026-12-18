import { useState } from "react";
import type { DiagnosticsJournal } from "./diagnostics/journal";
import { diarizationProblemOf, fatalProblemOf, lineProblemOf } from "./diagnostics/problem";
import { t } from "./i18n";
import { DeviceScreen } from "./ui/DeviceScreen";
import { canRecord as projectCanRecord, showsRestControls } from "./ui/deviceState";
import { ModeToggle } from "./ui/ModeToggle";
import { RecordButton } from "./ui/RecordButton";
import { RunStatus } from "./ui/RunStatus";
import { VuMeter } from "./ui/VuMeter";
import type { RecordingActions } from "./useRecordingActions";
import type { SessionWiring } from "./useSessionWiring";

interface StageProps {
  wiring: SessionWiring;
  actions: RecordingActions;
  journal: DiagnosticsJournal | undefined;
  meetingAvailable: boolean;
  infoOpen: boolean;
  importElapsedMs: number;
  annotationElapsedMs: number;
  onOpenInfo: () => void;
}

/** What the screen shows: the status line plus the screen for the device state. */
function StageScreen({
  wiring,
  actions,
  journal,
  importElapsedMs,
  annotationElapsedMs,
}: StageProps) {
  const { controller, problems, resolveRecovery } = wiring;
  return (
    <div className="screen__viewport">
      <RunStatus
        journal={journal}
        problem={lineProblemOf(problems)}
        onDismiss={wiring.dismissLineProblem}
      />
      <DeviceScreen
        deviceState={wiring.deviceState}
        engineSnapshot={wiring.engineSnapshot}
        importElapsedMs={importElapsedMs}
        fatalProblem={fatalProblemOf(problems)}
        recoveryCandidate={wiring.recoveryCandidate}
        mode={actions.mode}
        store={wiring.transcriptStore}
        session={wiring.session}
        annotationProblem={diarizationProblemOf(problems)}
        annotationElapsedMs={annotationElapsedMs}
        language={actions.language}
        meetingHint={actions.meetingHint}
        micDenied={actions.micDenied}
        setupHint={actions.setupHint}
        onStartDownload={() => {
          controller.dismissFailure();
          actions.beginModelLoad();
        }}
        onBack={() => controller.dismissFailure()}
        onRecover={() => void resolveRecovery("recover")}
        onDiscard={() => void resolveRecovery("discard")}
        onAnnotate={() => void controller.annotate()}
        onSpeakerCountChange={(count) => controller.setSpeakerCount(count)}
        collectDownloads={controller.collectDownloads}
        onRenameSpeaker={(speaker, name) => controller.renameSpeaker(speaker, name)}
        onLanguageChange={actions.setLanguage}
        onFileSelected={actions.handleFileSelected}
        onChooseFolder={actions.handleChooseImportFolder}
        onRetryMic={() => void actions.startRecording()}
        onPrepareRecording={() => void actions.prepareRecording()}
        journal={journal}
      />
    </div>
  );
}

/** The device screen, the record button and the controls beneath the panel. */
export function StageView(props: StageProps) {
  const { wiring, actions, infoOpen, meetingAvailable } = props;
  const { controller, deviceState, recording, session } = wiring;
  const canRecord = projectCanRecord({
    deviceState,
    recording,
    outputChosen: session.output.chosen,
  });

  return (
    <section className="stage">
      {/* Mounted but hidden during download/import/recovery to avoid a
          layout jump. */}
      {deviceState !== "recording" && deviceState !== "stopped" && (
        <div
          className="stage__toggle"
          data-visible={deviceState === "idle" || deviceState === "ready"}
        >
          <ModeToggle
            value={actions.mode}
            onChange={actions.changeMode}
            meetingAvailable={meetingAvailable}
          />
        </div>
      )}

      <div className="panel-wrap">
        <div className="mic-level">
          <VuMeter getLevel={controller.getLevel} active={recording} />
          <span className="mic-caption">{t("device.micCaption")}</span>
        </div>

        <div className="panel">
          <div className="screen">
            {/* `.screen__viewport` is the scrolling child — same
                pattern as `.info-modal__screen`. RunStatus renders
                alongside DeviceScreen, not instead of it, so both scroll
                together. */}
            <StageScreen {...props} />
          </div>
          {/* Disabled on `infoOpen`, otherwise clickable behind the info view. */}
          {/* `processing` is symbol-only. */}
          <RecordButton
            recording={recording}
            processing={deviceState === "importing"}
            disabled={!canRecord || session.busy || infoOpen}
            onClick={actions.toggleRecording}
          />
        </div>

        {/* `stopped` is included: clear-with-refresh is the only way back
            from a finished recording to the start screen. */}
        {showsRestControls(deviceState) && <RestControls {...props} />}
      </div>
    </section>
  );
}

function RestControls({ wiring, actions, onOpenInfo }: StageProps) {
  // Browser storage holds the only copy of the result: the first click asks, the second deletes.
  const fallback = wiring.session.output.isFallback;
  const [confirming, setConfirming] = useState(false);
  return (
    <>
      <button
        type="button"
        className="panel__engraving panel__clear"
        onMouseLeave={() => setConfirming(false)}
        onClick={
          fallback && !confirming ? () => setConfirming(true) : actions.handleClearAndRefresh
        }
      >
        {confirming ? t("clear.confirm") : t("clear.withRefresh")}
      </button>
      <p className="panel__hint">
        {t(fallback ? "clear.withRefreshHintFallback" : "clear.withRefreshHint")}
      </p>
      <button type="button" className="panel__engraving panel__mod" onClick={onOpenInfo}>
        {t("info.buttonLabel")}
      </button>
    </>
  );
}
