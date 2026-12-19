import type { ReactNode } from "react";
import type { DiagnosticsJournal } from "../diagnostics/journal";
import type { Problem } from "../diagnostics/problem";
import type { EngineSnapshot } from "../engine/engine";
import { t } from "../i18n";
import type { PickedAudioFile } from "../input/audioFileSource";
import type { TranscriptStore } from "../output/transcriptStore";
import type { AnnotationState } from "../session/sessionController";
import type { SessionSnapshot } from "../session/sessionSnapshot";
import type { SessionRecord } from "../storage/sessionStore";
import type { TranscriptionLanguage } from "../worker/model/transcriptionLanguage";
import { DemoLoop } from "./DemoLoop";
import type { DeviceState } from "./deviceState";
import { DownloadingScreen, ErrorScreen, IdleScreen, ImportingScreen } from "./FirstRunScreens";
import { ImportView } from "./ImportView";
import { LanguageSelect } from "./LanguageSelect";
import { LiveTranscript } from "./LiveTranscript";
import { MeetingRecordingView } from "./MeetingRecordingView";
import { MeetingView } from "./MeetingView";
import { MicDeniedScreen } from "./MicDeniedScreen";
import type { Mode } from "./ModeToggle";
import type { NextStepTarget } from "./nextStep";
import { RecordSetupView } from "./RecordSetupView";
import { RecoveryScreen } from "./RecoveryScreen";
import { StoppedScreen } from "./StoppedScreen";

export interface DeviceScreenProps {
  deviceState: DeviceState;
  engineSnapshot: EngineSnapshot;
  importElapsedMs: number;
  fatalProblem: Problem | null;
  recoveryCandidate: SessionRecord | null;
  mode: Mode;
  /** Which control carries the "next step" cue. */
  nextStep?: NextStepTarget | null;
  store: TranscriptStore;
  /** Forwarded whole; the router itself reads only `output.chosen`. */
  session: SessionSnapshot;
  /** Set (the `DIARIZATION_SKIPPED` Problem) only when diarization errored; null on a clean or empty skip. */
  annotationProblem: Problem | null;
  annotationElapsedMs: number;
  language: TranscriptionLanguage;
  meetingHint: string | null;
  micDenied: boolean;
  /** True right after a folder was (re)chosen — the "now press" instruction. */
  setupHint: boolean;
  /** §1: the model download is user-initiated. */
  onStartDownload: () => void;
  onBack?: () => void;
  onRecover: () => void;
  onDiscard: () => void;
  onAnnotate: () => void;
  onSpeakerCountChange: (count: number | null) => void;
  /** Collects files the session's sink holds that never reached a chosen folder (Firefox/Safari fallback). */
  collectDownloads?: (annotation: AnnotationState["status"]) => Promise<Map<string, Blob>>;
  /** SD-2: App wires it to `controller.renameSpeaker`. */
  onRenameSpeaker?: (speaker: number, name: string) => void;
  onLanguageChange: (language: TranscriptionLanguage) => void;
  /** U20: hands a picked import file's Blob to the pipeline. */
  onFileSelected: (file: PickedAudioFile) => void;
  onChooseFolder: () => void;
  onRetryMic: () => void;
  onPrepareRecording: () => void;
  journal?: Pick<DiagnosticsJournal, "entries">;
}

/**
 * Dispatches on `deviceState`/`mode` (App owns both). Deliberately NOT
 * `React.memo`: App's locale re-render invariant (see its `useLocale()` call)
 * needs every locale switch to reach every mounted `t()`. See ADR-0012.
 */
export function DeviceScreen(props: DeviceScreenProps) {
  const { deviceState } = props;
  if (deviceState === "idle")
    return <IdleScreen onStartDownload={props.onStartDownload} nextStep={props.nextStep} />;

  if (deviceState === "downloading")
    return <DownloadingScreen loadProgress={props.engineSnapshot.progress} />;

  if (deviceState === "importing")
    return (
      <ImportingScreen
        importPhase={props.session.processing.phase}
        importElapsedMs={props.importElapsedMs}
        ranges={props.session.processing.ranges}
      />
    );

  if (deviceState === "error") {
    return (
      <ErrorScreen
        problem={props.fatalProblem}
        onStartDownload={props.onStartDownload}
        onBack={props.onBack}
        engineFailed={props.engineSnapshot.status === "failed"}
        journal={props.journal}
      />
    );
  }

  if (deviceState === "recovery") {
    return (
      <RecoveryScreen
        recoveryCandidate={props.recoveryCandidate}
        onRecover={props.onRecover}
        onDiscard={props.onDiscard}
      />
    );
  }

  if (deviceState === "recording") return renderRecording(props);
  if (deviceState === "stopped") return renderStopped(props);
  return renderReadyLanding(props);
}

/**
 * The `ready` screen per `mode`. A plain render function, not a component, so
 * it adds no component level to the element tree.
 */
function renderReadyLanding(props: DeviceScreenProps) {
  const {
    language,
    onLanguageChange,
    micDenied,
    onRetryMic,
    mode,
    onFileSelected,
    session,
    onChooseFolder,
    meetingHint,
    nextStep,
  } = props;
  const languageControl = <LanguageSelect value={language} onChange={onLanguageChange} />;
  // A denied mic gets the same screen in every mode that acquires one; import needs none.
  if (micDenied && mode !== "import") return <MicDeniedScreen onRetry={onRetryMic} />;
  if (mode === "import") {
    return (
      <ImportView
        onFileSelected={onFileSelected}
        output={session.output}
        onChooseFolder={onChooseFolder}
        languageControl={languageControl}
        nextStep={nextStep}
      />
    );
  }
  if (mode === "meeting")
    return (
      <MeetingView
        output={session.output}
        onChooseFolder={onChooseFolder}
        hint={meetingHint}
        nextStep={nextStep}
        languageControl={languageControl}
      />
    );
  return renderRecordLanding(props, languageControl);
}

function renderRecording(props: DeviceScreenProps) {
  const { mode, store } = props;
  // Record-only meeting: no live transcript (see MeetingRecordingView.tsx).
  if (mode === "meeting") return <MeetingRecordingView />;
  // Both mic-silence paths report through the unified error channel (`RunStatus`) instead of a dedicated prop.
  // Whisper has no interim tier (KTD-W2); only the finalized log is ever shown.
  return <LiveTranscript store={store} />;
}

function renderStopped(props: DeviceScreenProps) {
  const {
    store,
    session,
    annotationProblem,
    onAnnotate,
    onSpeakerCountChange,
    collectDownloads,
    annotationElapsedMs,
    onRenameSpeaker,
  } = props;
  return (
    <StoppedScreen
      store={store}
      session={session}
      annotationProblem={annotationProblem}
      onAnnotate={onAnnotate}
      onSpeakerCountChange={onSpeakerCountChange}
      collectDownloads={collectDownloads}
      annotationElapsedMs={annotationElapsedMs}
      onRenameSpeaker={onRenameSpeaker}
    />
  );
}

function renderRecordLanding(props: DeviceScreenProps, languageControl: ReactNode) {
  const { session, setupHint, onPrepareRecording, nextStep } = props;
  if (!session.output.chosen || setupHint) {
    return (
      <RecordSetupView
        output={session.output}
        onChooseFolder={onPrepareRecording}
        nextStep={nextStep}
        languageControl={languageControl}
      />
    );
  }
  // The dropdown lives here too: a restored-folder session never passes
  // through `RecordSetupView`, so record mode would otherwise have no language control.
  return (
    <>
      <DemoLoop />
      {/* R11 requires the consent sentence before the first possible press
          of the record button — this fall-through is the second place
          (besides `RecordSetupView`'s ready branch) where the button is
          live. Sits above the language dropdown so it stays readable when
          the record button crowds the screen's bottom edge. */}
      <p className="consent-note">{t("consent.note")}</p>
      {languageControl}
    </>
  );
}
