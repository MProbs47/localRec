/**
 * The composition root. Builds the Engine, the TranscriptStore/SessionStore/
 * WakeLock and the SessionController once, projects device state from the
 * engine and session snapshots, holds only view state (mode, hints, the info
 * window, the timers, the recovery offer) and renders the device chrome.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { canCaptureSystemAudio } from "./audio/systemAudio";
import type { DiagnosticsJournal } from "./diagnostics/journal";
import {
  diarizationProblemOf,
  fatalProblemOf,
  insertProblem,
  lineProblemOf,
  type Problem,
  type ProblemCode,
  problemOf,
  withoutCode,
  withoutProblem,
} from "./diagnostics/problem";
import { Engine } from "./engine/engine";
import { t } from "./i18n";
import { useLocale } from "./i18n/useLocale";
import type { PickedAudioFile } from "./input/audioFileSource";
import { deleteFallbackArtifacts } from "./output/fileSink";
import { TranscriptStore } from "./output/transcriptStore";
import { type Clock, systemClock } from "./runtime/clock";
import { getBrowserWakeLockProvider, WakeLockController } from "./runtime/wakeLock";
import { SessionController } from "./session/sessionController";
import { clearAppShellCache } from "./storage/appShellCache";
import { findCrashCandidates, recoverSession } from "./storage/recovery";
import { type SessionRecord, SessionStore } from "./storage/sessionStore";
import { DeviceScreen } from "./ui/DeviceScreen";
import {
  canRecord as projectCanRecord,
  projectDeviceState,
  showsRestControls,
} from "./ui/deviceState";
import { formatTimer } from "./ui/format";
import { InfoView } from "./ui/InfoView";
import { LineInJack } from "./ui/LineInJack";
import { LocaleSwitch } from "./ui/LocaleSwitch";
import { type Mode, ModeToggle } from "./ui/ModeToggle";
import { RecordButton } from "./ui/RecordButton";
import { RunStatus } from "./ui/RunStatus";
import { Steps } from "./ui/Steps";
import { VuMeter } from "./ui/VuMeter";
import type { TranscriptionLanguage } from "./worker/model/transcriptionLanguage";
import "./ui/theme.css";

// `App.problems.test.tsx` imports `reportPassGaps` through this path.
export { reportPassGaps } from "./session/sessionController";

export interface AppProps {
  /** Test seam: a silent clock avoids real setInterval ticks. */
  clock?: Clock;
  /** Created once above `App` (`main.tsx`); never changes. */
  journal?: DiagnosticsJournal;
}

export default function App({ clock = systemClock, journal }: AppProps = {}) {
  // Subscribes the whole tree to locale changes: `t()` is a plain module read
  // and re-renders nothing by itself. Return value unused, not a dead call —
  // and no `React.memo` may sit between here and any `t()` text
  // (`DeviceScreen` relies on this).
  useLocale();

  const [infoOpen, setInfoOpen] = useState(false);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [recoveryCandidate, setRecoveryCandidate] = useState<SessionRecord | null>(null);
  const [mode, setMode] = useState<Mode>("record");
  const meetingAvailable = useMemo(() => canCaptureSystemAudio(), []);
  const [meetingHint, setMeetingHint] = useState<string | null>(null);
  const [micDenied, setMicDenied] = useState(false);
  const [problems, setProblems] = useState<readonly Problem[]>([]);
  const [setupHint, setSetupHint] = useState(false);
  const [importElapsedMs, setImportElapsedMs] = useState(0);

  const [language, setLanguage] = useState<TranscriptionLanguage>("de");
  const [annotationElapsedMs, setAnnotationElapsedMs] = useState(0);

  const transcriptStoreRef = useRef<TranscriptStore | null>(null);
  if (transcriptStoreRef.current === null) {
    transcriptStoreRef.current = new TranscriptStore();
  }

  const sessionStoreRef = useRef<SessionStore | null>(null);
  if (sessionStoreRef.current === null) sessionStoreRef.current = new SessionStore();
  const wakeLockRef = useRef<WakeLockController | null>(null);
  if (wakeLockRef.current === null) {
    const provider = getBrowserWakeLockProvider();
    wakeLockRef.current = provider ? new WakeLockController(provider) : null;
  }
  // A ref, not state: nothing renders from it, and it must survive the folder
  // picker's await without re-rendering the screen being clicked through.
  const parkedImportRef = useRef<PickedAudioFile | null>(null);

  // Set at dispatch regardless of outcome; checked by the mount scan below
  // before it lands a recovery offer.
  const recoveryConsumedRef = useRef(false);

  const engineRef = useRef<Engine | null>(null);
  if (engineRef.current === null) {
    engineRef.current = new Engine({ journal });
  }
  const engine = engineRef.current;
  const engineSnapshot = useSyncExternalStore(engine.subscribe, engine.getSnapshot);

  const reportProblem = useCallback(
    (p: Problem) => {
      journal?.append("PROBLEM_REPORTED", p.detail ? `${p.code} ${p.detail}` : p.code);
      setProblems((prev) => insertProblem(prev, p));
    },
    [journal],
  );

  const clearProblem = useCallback((code: ProblemCode) => {
    setProblems((prev) => withoutCode(prev, code));
  }, []);

  // Built after `reportProblem`/`clearProblem` because their identity is
  // stable; a ref initialiser, not `useMemo`, because React may discard the
  // latter.
  const controllerRef = useRef<SessionController | null>(null);
  if (controllerRef.current === null) {
    controllerRef.current = new SessionController({
      engine,
      transcriptStore: transcriptStoreRef.current!,
      sessionStore: sessionStoreRef.current!,
      wakeLock: wakeLockRef.current,
      onProblem: reportProblem,
      clearProblem,
    });
  }
  const controller = controllerRef.current;
  const session = useSyncExternalStore(controller.subscribe, controller.getSnapshot);

  const deviceState = projectDeviceState({
    engineStatus: engineSnapshot.status,
    session,
    recoveryOffered: recoveryCandidate !== null,
  });
  const recording = deviceState === "recording";

  useEffect(() => {
    const onRejection = (event: PromiseRejectionEvent) => {
      const reason = event.reason;
      const message = reason instanceof Error ? reason.message : String(reason);
      reportProblem(problemOf("UNEXPECTED_REJECTION", { context: { error: message } }));
    };
    // Backstop for a synchronous throw outside the React tree (an event
    // handler before its first `await`, a timer callback, …). Render throws
    // never reach here: in React 19 a boundary-caught render throw goes to
    // onCaughtError (console only) and never fires a window `error` event,
    // so this and `APP_CRASHED` cover disjoint paths — one crash, one report.
    const onError = (event: ErrorEvent) => {
      const error = event.error;
      const message = error instanceof Error ? error.message : event.message;
      reportProblem(problemOf("UNEXPECTED_ERROR", { context: { error: message } }));
    };
    window.addEventListener("unhandledrejection", onRejection);
    window.addEventListener("error", onError);
    return () => {
      window.removeEventListener("unhandledrejection", onRejection);
      window.removeEventListener("error", onError);
    };
  }, [reportProblem]);

  // Best-effort wipe; `clearAppShellCache` runs outside the try because it
  // must not be skipped. Models and exported files are kept on purpose.
  const handleClearAndRefresh = useCallback(() => {
    void (async () => {
      try {
        await sessionStoreRef.current?.deleteAllSessions();
        await deleteFallbackArtifacts();
      } catch {
        // best effort — fall through to the reload either way
      }
      await clearAppShellCache();
      window.location.reload();
    })();
  }, []);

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
  }, [controller, language]);

  const prepareRecording = useCallback(async () => {
    const { chosen } = await controller.chooseOutputTarget();
    if (!chosen) return; // picker cancelled → screen stays on «Speicherort wählen» ("choose storage location")
    setSetupHint(true);
    setMicDenied((await controller.probeMicrophone()) === "denied");
  }, [controller]);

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
    [session.output.chosen, controller, language],
  );

  useEffect(() => controller.attach(), [controller]);

  useEffect(() => {
    if (engineSnapshot.status === "failed") {
      reportProblem(problemOf("MODEL_LOAD_FAILED", { detail: engineSnapshot.error ?? undefined }));
    }
  }, [engineSnapshot.status, engineSnapshot.error, reportProblem]);

  // Must happen the instant `session.phase` flips to `'recording'`: the
  // recording-clock effect below computes `startedAt` from `elapsedMs` at
  // that same flip, so resetting any later would carry over a stale value.
  useEffect(() => {
    if (session.phase === "recording") {
      setElapsedMs(0);
    }
  }, [session.phase]);

  useEffect(() => {
    const store = sessionStoreRef.current;
    if (!store) return;
    let cancelled = false;

    void findCrashCandidates(store)
      .then((candidates) => {
        if (cancelled || candidates.length === 0) return;
        if (recoveryConsumedRef.current) return;
        // Arrival guard: the async lookup can resolve after a recording has
        // already begun. The latch and this guard defend different facts:
        // the latch says "this user has already started something", the
        // guard says "a session is running right now".
        if (controller.getSnapshot().phase !== "idle") return;
        setRecoveryCandidate(candidates[0]);
      })
      .catch((error: unknown) => {
        reportProblem(
          problemOf("RECOVERY_SCAN_FAILED", {
            context: { error: error instanceof Error ? error.message : String(error) },
          }),
        );
      });

    return () => {
      cancelled = true;
    };
    // Both identities are stable, so this still runs once per mount.
  }, [reportProblem, controller]);

  useEffect(() => {
    const wakeLock = wakeLockRef.current;
    if (!wakeLock) return;
    const onVisibility = () =>
      void wakeLock.handleVisibilityChange(document.visibilityState).catch(() => {});
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  useEffect(() => {
    if (!recording) return;
    const startedAt = clock.now() - elapsedMs;
    const id = clock.setInterval(() => setElapsedMs(clock.now() - startedAt), 250);
    return () => clock.clearInterval(id);
    // elapsedMs intentionally excluded: it is the running value we set here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recording, clock]);

  useEffect(() => {
    if (session.annotation.status !== "running") {
      setAnnotationElapsedMs(0);
      return;
    }
    const startedAt = clock.now();
    setAnnotationElapsedMs(0);
    const id = clock.setInterval(() => setAnnotationElapsedMs(clock.now() - startedAt), 500);
    return () => clock.clearInterval(id);
  }, [session.annotation.status, clock]);

  // Not merged with the annotation timer above: each needs its own gating
  // value and setter, for no real second caller.
  useEffect(() => {
    if (deviceState !== "importing") return;
    const startedAt = clock.now();
    setImportElapsedMs(0);
    const id = clock.setInterval(() => setImportElapsedMs(clock.now() - startedAt), 500);
    return () => clock.clearInterval(id);
  }, [deviceState, clock]);

  const beginModelLoad = useCallback(() => {
    engine.load();
  }, [engine]);

  // Not `canRecord` below: model readiness is Engine's concern, not the
  // session's; `canRecord` also folds in the output-target check.
  const startable = deviceState === "ready" || deviceState === "stopped";

  const startRecording = useCallback(async () => {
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
  }, [controller, mode, language, startable]);

  const resolveRecovery = useCallback(
    async (action: "recover" | "discard") => {
      const store = sessionStoreRef.current;
      const candidate = recoveryCandidate;
      setRecoveryCandidate(null);
      if (store && candidate) {
        if (action === "recover") {
          const outcome = await recoverSession(store, candidate.id, Date.now());
          if (outcome) {
            controller.adoptRecoveredTranscript(
              outcome.segments.map((s) => ({ text: s.text, startMs: s.startMs, endMs: s.endMs })),
            );
          }
        } else {
          await store.closeSession(candidate.id, Date.now());
        }
      }
    },
    [recoveryCandidate, controller],
  );

  const toggleRecording = useCallback(() => {
    if (recording) {
      void controller.stop();
      return;
    }
    // Defensive backstop — the RecordButton is already disabled without a target.
    if (!session.output.chosen) return;
    void startRecording();
  }, [recording, session.output.chosen, startRecording, controller]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setInfoOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const canRecord = projectCanRecord({
    deviceState,
    recording,
    outputChosen: session.output.chosen,
  });

  return (
    <main className="device" data-state={deviceState}>
      {/* ── Head: title + subtitle left, mic + LED right ─────────────────── */}
      <header className="device__head">
        <div className="device__title-block">
          <h1 className="device__title">
            {t("header.brandLocal")}
            <span className="device__title-rec">{t("header.brandRec")}</span>
          </h1>
          <div className="device__hairline" role="presentation" />
          <p className="device__subtitle">{t("header.subtitleTagline")}</p>
          <p className="device__subtitle">{t("header.subtitleFlightMode")}</p>
        </div>
        <div className="device__head-right">
          <div className="device__head-actions">
            <LocaleSwitch />
          </div>
          <div className="device__mic">
            <span className="mic-grille" aria-hidden="true" />
            <span className="led" aria-hidden="true" />
          </div>
        </div>
      </header>

      {/* ── Stage: display frame (page-centered), VU as overlay on the panel ─ */}
      <section className="stage">
        {/* Mounted but hidden during download/import/recovery to avoid a
            layout jump. */}
        {deviceState !== "recording" && deviceState !== "stopped" && (
          <div
            className="stage__toggle"
            data-visible={deviceState === "idle" || deviceState === "ready"}
          >
            <ModeToggle
              value={mode}
              onChange={(next) => {
                setMeetingHint(null); // a fresh mode starts without a stale meeting hint
                setMicDenied(false); // …and without a stale mic-denied screen
                setMode(next);
              }}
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
              <div className="screen__viewport">
                <RunStatus
                  journal={journal}
                  problem={lineProblemOf(problems)}
                  onDismiss={() =>
                    setProblems((prev) => {
                      const line = lineProblemOf(prev);
                      return line ? withoutProblem(prev, line) : prev;
                    })
                  }
                />
                <DeviceScreen
                  deviceState={deviceState}
                  engineSnapshot={engineSnapshot}
                  importElapsedMs={importElapsedMs}
                  fatalProblem={fatalProblemOf(problems)}
                  recoveryCandidate={recoveryCandidate}
                  mode={mode}
                  store={transcriptStoreRef.current!}
                  session={session}
                  annotationProblem={diarizationProblemOf(problems)}
                  annotationElapsedMs={annotationElapsedMs}
                  language={language}
                  meetingHint={meetingHint}
                  micDenied={micDenied}
                  setupHint={setupHint}
                  onStartDownload={beginModelLoad}
                  onRecover={() => void resolveRecovery("recover")}
                  onDiscard={() => void resolveRecovery("discard")}
                  onAnnotate={() => void controller.annotate()}
                  onSpeakerCountChange={(count) => controller.setSpeakerCount(count)}
                  collectDownloads={controller.collectDownloads}
                  onRenameSpeaker={(speaker, name) => controller.renameSpeaker(speaker, name)}
                  onLanguageChange={setLanguage}
                  onFileSelected={handleFileSelected}
                  onChooseFolder={handleChooseImportFolder}
                  onRetryMic={() => void startRecording()}
                  onPrepareRecording={() => void prepareRecording()}
                  journal={journal}
                />
              </div>
            </div>
            {/* Disabled on `infoOpen`, otherwise clickable behind the info view. */}
            {/* `processing` is symbol-only. */}
            <RecordButton
              recording={recording}
              processing={deviceState === "importing"}
              disabled={!canRecord || session.busy || infoOpen}
              onClick={toggleRecording}
            />
          </div>

          {/* `stopped` is included: clear-with-refresh is the only way back
              from a finished recording to the start screen. */}
          {showsRestControls(deviceState) && (
            <>
              <button
                type="button"
                className="panel__engraving panel__clear"
                onClick={handleClearAndRefresh}
                title={t("clear.withRefreshHint")}
              >
                {t("clear.withRefresh")}
              </button>
              <button
                type="button"
                className="panel__engraving panel__mod"
                onClick={() => setInfoOpen(true)}
              >
                {t("info.buttonLabel")}
              </button>
            </>
          )}
        </div>
      </section>

      {/* ── Foot: steps + jack left, timer + status right ─────────────────── */}
      <footer className="device__foot">
        <div className="foot__left">
          <LineInJack />
          <Steps
            deviceState={deviceState}
            modelReady={engineSnapshot.status === "ready"}
            finalizing={session.finalizing}
            output={session.output}
            mode={mode}
            annotation={session.annotation.status}
          />
        </div>
        <div className="foot__right">
          {recording && <span className="device__rec">{t("device.recBadge")}</span>}
          <span className="device__timer">
            {formatTimer(recording || deviceState === "stopped" ? elapsedMs : 0)}
          </span>
          <span className="device__status">{t("device.status")}</span>
        </div>
      </footer>

      {infoOpen && <InfoView onClose={() => setInfoOpen(false)} />}
    </main>
  );
}
