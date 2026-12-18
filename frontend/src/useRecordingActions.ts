import { useCallback, useRef, useState } from "react";
import { t } from "./i18n";
import type { PickedAudioFile } from "./input/audioFileSource";
import { deleteFallbackArtifacts } from "./output/fileSink";
import { clearAppShellCache } from "./storage/appShellCache";
import type { SessionStore } from "./storage/sessionStore";
import type { Mode } from "./ui/ModeToggle";
import type { SessionWiring } from "./useSessionWiring";
import { DEFAULT_LANGUAGE, type TranscriptionLanguage } from "./worker/model/transcriptionLanguage";

// Best-effort wipe; `clearAppShellCache` runs outside the try because it
// must not be skipped. Models and exported files are kept on purpose.
function useClearAndRefresh(sessionStore: SessionStore) {
  return useCallback(() => {
    void (async () => {
      try {
        await sessionStore.deleteAllSessions();
        await deleteFallbackArtifacts();
      } catch {
        // best effort — fall through to the reload either way
      }
      await clearAppShellCache();
      window.location.reload();
    })();
  }, [sessionStore]);
}

function useImportActions(
  wiring: SessionWiring,
  language: TranscriptionLanguage,
  setSetupHint: (hint: boolean) => void,
  setMicDenied: (denied: boolean) => void,
) {
  const { controller, session, recoveryConsumedRef } = wiring;
  // A ref, not state: nothing renders from it, and it must survive the folder
  // picker's await without re-rendering the screen being clicked through.
  const parkedImportRef = useRef<PickedAudioFile | null>(null);

  // Two pickers need two gestures, hence park/launch. The launch stays here
  // rather than inside `chooseOutputTarget()`: that is also record mode's
  // folder step, and a record-mode folder pick must not start a parked file.
  const handleChooseImportFolder = useCallback(() => {
    void controller.chooseOutputTarget().then(({ chosen }) => {
      // Cancelled or failed — the picked file stays parked.
      if (!chosen) return;

      const parked = parkedImportRef.current;
      parkedImportRef.current = null;
      if (parked) {
        recoveryConsumedRef.current = true;
        void controller.importAudio(parked.blob, language);
      }
    });
  }, [controller, language, recoveryConsumedRef]);

  const prepareRecording = useCallback(async () => {
    const { chosen } = await controller.chooseOutputTarget();
    if (!chosen) return; // picker cancelled → screen stays on «Speicherort wählen» ("choose storage location")
    setSetupHint(true);
    setMicDenied((await controller.probeMicrophone()) === "denied");
  }, [controller, setSetupHint, setMicDenied]);

  // Without a folder the file is parked; `handleChooseImportFolder` launches
  // it (two-gesture rule).
  const handleFileSelected = useCallback(
    (file: PickedAudioFile) => {
      if (!session.output.chosen) {
        parkedImportRef.current = file;
        return;
      }
      recoveryConsumedRef.current = true;
      void controller.importAudio(file.blob, language);
    },
    [session.output.chosen, controller, language, recoveryConsumedRef],
  );
  return { handleChooseImportFolder, prepareRecording, handleFileSelected };
}

interface StartInputs {
  wiring: SessionWiring;
  mode: Mode;
  language: TranscriptionLanguage;
  setMicDenied: (denied: boolean) => void;
  setSetupHint: (hint: boolean) => void;
  setMeetingHint: (hint: string | null) => void;
}

function useStartRecording({
  wiring: { controller, recoveryConsumedRef, deviceState },
  mode,
  language,
  setMicDenied,
  setSetupHint,
  setMeetingHint,
}: StartInputs) {
  // Not `canRecord`: model readiness is Engine's concern, not the session's;
  // `canRecord` also folds in the output-target check.
  const startable = deviceState === "ready" || deviceState === "stopped";

  return useCallback(async () => {
    // Cleared before dispatch, not from the outcome, so they clear the
    // instant the button is pressed.
    setMicDenied(false); // clear a prior denial (either mode); a fresh attempt re-sets it if denied again
    if (mode !== "meeting") {
      setSetupHint(false); // the "now press the button" instruction has served its purpose
    } else {
      setMeetingHint(null);
    }
    // Latch set at dispatch, not from the outcome.
    recoveryConsumedRef.current = true;
    const outcome = await controller.start({
      mode: mode === "meeting" ? "meeting" : "record",
      language,
      startable,
    });
    if (outcome === "started" || outcome === "rejected" || outcome === "start-failed") return;
    if (outcome === "mic-denied") {
      // Same dedicated screen in both modes (ticket #12) — MEETING_START_FAILED
      // is still reported for the meeting-mode denial (sessionController.ts),
      // an existing-test-pinned status-line report this ticket leaves as-is.
      setMicDenied(true);
      return;
    }
    if (outcome === "no-system-audio") {
      setMeetingHint(t("meeting.noSystemAudioHint"));
      return;
    }
    if (outcome === "cancelled") {
      setMeetingHint(null); // user changed their mind — silent, back to ready
      return;
    }
    // 'capture-failed'
    setMeetingHint(t("meeting.captureFailedHint"));
  }, [
    controller,
    mode,
    language,
    startable,
    recoveryConsumedRef,
    setMicDenied,
    setSetupHint,
    setMeetingHint,
  ]);
}

/**
 * The view state that only the handlers write (mode, language, the three
 * hints) and the handlers themselves: record, stop, import, folder, clear.
 */
export function useRecordingActions(wiring: SessionWiring) {
  const { controller, engine, session, recording } = wiring;
  const [mode, setMode] = useState<Mode>("record");
  const [meetingHint, setMeetingHint] = useState<string | null>(null);
  const [micDenied, setMicDenied] = useState(false);
  const [setupHint, setSetupHint] = useState(false);
  const [language, setLanguage] = useState<TranscriptionLanguage>(DEFAULT_LANGUAGE);

  const importActions = useImportActions(wiring, language, setSetupHint, setMicDenied);
  const handleClearAndRefresh = useClearAndRefresh(wiring.sessionStore);
  const beginModelLoad = useCallback(() => {
    engine.load();
  }, [engine]);
  const startRecording = useStartRecording({
    wiring,
    mode,
    language,
    setMicDenied,
    setSetupHint,
    setMeetingHint,
  });

  const toggleRecording = useCallback(() => {
    if (recording) {
      void controller.stop();
      return;
    }
    // Defensive backstop — the RecordButton is already disabled without a target.
    if (!session.output.chosen) return;
    void startRecording();
  }, [recording, session.output.chosen, startRecording, controller]);

  const changeMode = (next: Mode) => {
    setMeetingHint(null); // a fresh mode starts without a stale meeting hint
    setMicDenied(false); // …and without a stale mic-denied screen
    setMode(next);
  };
  return {
    mode,
    language,
    meetingHint,
    micDenied,
    setupHint,
    setLanguage,
    changeMode,
    handleClearAndRefresh,
    beginModelLoad,
    startRecording,
    toggleRecording,
    ...importActions,
  };
}

export type RecordingActions = ReturnType<typeof useRecordingActions>;
