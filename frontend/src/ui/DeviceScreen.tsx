import type { ReactNode } from "react";
import type { DiagnosticsJournal } from "../diagnostics/journal";
import type { Problem } from "../diagnostics/problem";
import type { EngineSnapshot } from "../engine/engine";
import { t } from "../i18n";
import type { PickedAudioFile } from "../input/audioFileSource";
import type { TranscriptStore } from "../output/transcriptStore";
import type { SessionSnapshot } from "../session/sessionController";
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
import { RecordSetupView } from "./RecordSetupView";
import { RecoveryScreen } from "./RecoveryScreen";
import { StoppedScreen } from "./StoppedScreen";

export interface DeviceScreenProps {
  /** App's device-state machine (`DeviceState`, `App.tsx`) — selects which screen below is shown. */
  deviceState: DeviceState;
  /** The model engine's live snapshot (`engine.ts`) — read for `.progress` (downloading) and `.status === 'failed'` (error). */
  engineSnapshot: EngineSnapshot;
  /** Elapsed time of the running import, in ms (`ImportingScreen`'s timer). */
  importElapsedMs: number;
  /** The at-most-one fatal `Problem` (`../diagnostics/problem.ts`, `fatalProblemOf`). */
  fatalProblem: Problem | null;
  /** The crashed-session candidate offered on the `recovery` screen, or null (`storage/recovery.ts`). */
  recoveryCandidate: SessionRecord | null;
  /** The active landing mode (record/import/meeting, `ModeToggle`) — selects the `ready` screen's branch. */
  mode: Mode;
  /** The finalized-transcript store, read by `LiveTranscript`/`StoppedScreen` (`transcriptStore.ts`). */
  store: TranscriptStore;
  /**
   * The session aggregate's snapshot (`SessionController`): forwarded whole
   * to `StoppedScreen`/`ImportingScreen`/the three `ready`-mode landings,
   * which each read only the fields they use. The router itself reads only
   * `output.chosen`, for the `ready`-branch decisions below.
   */
  session: SessionSnapshot;
  /**
   * The `DIARIZATION_SKIPPED` `Problem` (`../diagnostics/problem.ts`,
   * `diarizationProblemOf`) when diarization was skipped because it errored,
   * or null on the clean/empty skip.
   */
  annotationProblem: Problem | null;
  /** How long the current speaker step has been running, in ms. */
  annotationElapsedMs: number;
  /** The selected transcription language, fed into the shared `LanguageSelect`. */
  language: TranscriptionLanguage;
  /** The meeting-mode retry hint surfaced by `MeetingView` (App.tsx's `meetingHint`), or null. */
  meetingHint: string | null;
  /** True after the last `getUserMedia` attempt was denied/failed (App.tsx's `startRecording`). */
  micDenied: boolean;
  /** True right after a folder was (re)chosen — the "now press" instruction. */
  setupHint: boolean;
  /** §1: starts the (user-initiated) model download. */
  onStartDownload: () => void;
  /** Resumes a crashed session offered on the `recovery` screen. */
  onRecover: () => void;
  /** Discards a crashed session offered on the `recovery` screen. */
  onDiscard: () => void;
  /** Runs the on-demand speaker annotation (Phase D, hybrid timing). */
  onAnnotate: () => void;
  /** Sets the user-stated speaker count (null = automatic). */
  onSpeakerCountChange: (count: number | null) => void;
  /** Firefox/Safari fallback-honesty fix: collects every file the session's sink is holding that never reached a real chosen folder. */
  collectDownloads?: () => Promise<Map<string, Blob>>;
  /** SD-2: forwarded to `StoppedScreen`/`SpeakerView` — App.tsx wires it to `controller.renameSpeaker`. */
  onRenameSpeaker?: (speaker: number, name: string) => void;
  /** Changes the shared transcription language. */
  onLanguageChange: (language: TranscriptionLanguage) => void;
  /** U20: hands a picked import file's Blob to the pipeline. */
  onFileSelected: (file: PickedAudioFile) => void;
  /** Opens the folder picker for the import/meeting landings (App.tsx's `handleChooseImportFolder`). */
  onChooseFolder: () => void;
  /** Re-attempts the recording in place after a denied mic (App.tsx's `startRecording`). */
  onRetryMic: () => void;
  /** Opens the folder picker for the record-mode setup screen (App.tsx's `prepareRecording`). */
  onPrepareRecording: () => void;
  /** The Diagnostics Journal, read when the error screen's copy button is clicked. */
  journal?: Pick<DiagnosticsJournal, "entries">;
}

/**
 * Dispatches directly on `deviceState`/`mode` (App owns both) — each screen
 * below gets only its own props, no pass-through wrapper.
 *
 * Deliberately NOT wrapped in `React.memo` — App's locale re-render
 * invariant (the comment above its `useLocale()` call) requires every
 * locale switch to reach every mounted `t()` call, and a memo here would
 * silently stop that for whichever branch is on screen at the time.
 */
export function DeviceScreen(props: DeviceScreenProps) {
  const { deviceState } = props;
  // The model load is user-initiated — nothing is fetched until this.
  if (deviceState === "idle") return <IdleScreen onStartDownload={props.onStartDownload} />;

  if (deviceState === "downloading")
    return <DownloadingScreen loadProgress={props.engineSnapshot.progress} />;

  if (deviceState === "importing")
    return (
      <ImportingScreen
        importPhase={props.session.processing.phase}
        importElapsedMs={props.importElapsedMs}
      />
    );

  if (deviceState === "error") {
    return (
      <ErrorScreen
        problem={props.fatalProblem}
        onStartDownload={props.onStartDownload}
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
 * The `ready` screen: import screen, meeting screen, or the looping demo, per the
 * active `mode`. The one shared language dropdown all three landings mount once
 * the folder is set. A plain render function, not a component, so it adds no
 * component level to the element tree.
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
  } = props;
  const languageControl = <LanguageSelect value={language} onChange={onLanguageChange} />;
  // A denied mic gets the same dedicated screen in every mode that acquires
  // one (record + meeting): name why the last attempt didn't start and offer
  // a one-click in-place retry. Checked before the mode dispatch below so
  // meeting mode doesn't bypass it via its own `mode === 'meeting'` branch
  // (ticket #12 — one screen, no per-mode special case). This short-circuits
  // import mode too; that is safe ONLY because ModeToggle's onChange clears
  // the flag on every mode switch — that clear is load-bearing.
  if (micDenied) return <MicDeniedScreen onRetry={onRetryMic} />;
  if (mode === "import") {
    return (
      <ImportView
        onFileSelected={onFileSelected}
        output={session.output}
        onChooseFolder={onChooseFolder}
        languageControl={languageControl}
      />
    );
  }
  if (mode === "meeting")
    return (
      <MeetingView
        output={session.output}
        onChooseFolder={onChooseFolder}
        hint={meetingHint}
        languageControl={languageControl}
      />
    );
  return renderRecordLanding(props, languageControl);
}

function renderRecording(props: DeviceScreenProps) {
  const { mode, store } = props;
  // Record-only meeting: no live transcript (see MeetingRecordingView.tsx).
  // Both mic-silence paths report through the unified error channel
  // (`RunStatus`) instead of a dedicated prop.
  if (mode === "meeting") return <MeetingRecordingView />;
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
  const { session, setupHint, onPrepareRecording } = props;
  // Folder-first setup, and the "now press" instruction right after it
  // (see `RecordSetupView`/`prepareRecording`).
  if (!session.output.chosen || setupHint) {
    return (
      <RecordSetupView
        output={session.output}
        onChooseFolder={onPrepareRecording}
        languageControl={languageControl}
      />
    );
  }
  // The language dropdown lives here too: a restored-folder session never
  // passes through `RecordSetupView`, so without it record mode would have
  // no way to set the transcription language at all.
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
