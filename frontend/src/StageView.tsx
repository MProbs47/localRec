import { useEffect, useRef, useState } from "react";
import type { DiagnosticsJournal } from "./diagnostics/journal";
import { diarizationProblemOf, fatalProblemOf, lineProblemOf } from "./diagnostics/problem";
import { t } from "./i18n";
import { DeviceScreen } from "./ui/DeviceScreen";
import { canRecord as projectCanRecord, showsRestControls } from "./ui/deviceState";
import { ModeToggle } from "./ui/ModeToggle";
import { nextStepTarget } from "./ui/nextStep";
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
  const nextStep = nextStepTarget(wiring.deviceState, actions.mode, wiring.session.output);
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
        nextStep={nextStep}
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
  const nextStep = nextStepTarget(deviceState, actions.mode, session.output);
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
            cued={nextStep === "record"}
          />
        </div>

        {/* `stopped` is included: start-over is the only way back from a finished
            recording to the start screen. Hidden while speakers are detected: a
            reload would kill the running detection. */}
        {showsRestControls(deviceState) && session.annotation.status !== "running" && (
          <RestControls {...props} />
        )}
      </div>
    </section>
  );
}

function RestControls({ wiring, actions, onOpenInfo }: StageProps) {
  // Browser storage may hold the only copy of the result: the first click asks, the second deletes.
  const fallback = wiring.session.output.isFallback;
  const [confirming, setConfirming] = useState(false);
  const startOverRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  useEffect(() => {
    if (confirming) cancelRef.current?.focus();
    else if (returnFocus.current) {
      returnFocus.current = false;
      startOverRef.current?.focus();
    }
  }, [confirming]);
  const back = () => {
    returnFocus.current = true;
    setConfirming(false);
  };
  return (
    <>
      {confirming ? (
        <fieldset
          className="panel__confirm"
          onKeyDown={(e) => {
            if (e.key === "Escape") back();
          }}
        >
          <p>{t(fallback ? "clear.withRefreshHintFallback" : "clear.withRefreshHint")}</p>
          <div className="panel__confirm-actions">
            <button
              type="button"
              className="panel__engraving"
              onClick={actions.handleClearAndRefresh}
            >
              {t("clear.delete")}
            </button>
            <button type="button" className="panel__engraving" ref={cancelRef} onClick={back}>
              {t("clear.cancel")}
            </button>
          </div>
        </fieldset>
      ) : (
        <button
          type="button"
          className="panel__engraving panel__clear"
          ref={startOverRef}
          onClick={() => setConfirming(true)}
        >
          {t("clear.withRefresh")}
        </button>
      )}
      {/* The confirm explanation takes the whole engraving row. */}
      {!confirming && (
        <button type="button" className="panel__engraving panel__mod" onClick={onOpenInfo}>
          {t("info.buttonLabel")}
        </button>
      )}
    </>
  );
}
