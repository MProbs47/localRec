import { useEffect, useRef, useSyncExternalStore } from "react";
import type { DiagnosticsJournal } from "./diagnostics/journal";
import { problemOf } from "./diagnostics/problem";
import { Engine, type EngineSnapshot } from "./engine/engine";
import { TranscriptStore } from "./output/transcriptStore";
import { getBrowserWakeLockProvider, WakeLockController } from "./runtime/wakeLock";
import { SessionController } from "./session/sessionController";
import { SessionStore } from "./storage/sessionStore";
import { projectDeviceState } from "./ui/deviceState";
import { useProblemChannel } from "./useProblemChannel";
import { useRecoveryOffer } from "./useRecoveryOffer";

function useStoresAndEngine(journal: DiagnosticsJournal | undefined) {
  const transcriptStoreRef = useRef<TranscriptStore | null>(null);
  transcriptStoreRef.current ??= new TranscriptStore();
  const sessionStoreRef = useRef<SessionStore | null>(null);
  sessionStoreRef.current ??= new SessionStore();
  const wakeLockRef = useRef<WakeLockController | null>(null);
  if (wakeLockRef.current === null) {
    const provider = getBrowserWakeLockProvider();
    wakeLockRef.current = provider ? new WakeLockController(provider) : null;
  }

  // Set at dispatch regardless of outcome; checked by the mount scan in
  // `useRecoveryOffer` before it lands a recovery offer.
  const recoveryConsumedRef = useRef(false);

  const engineRef = useRef<Engine | null>(null);
  engineRef.current ??= new Engine({ journal });
  return {
    transcriptStore: transcriptStoreRef.current,
    sessionStore: sessionStoreRef.current,
    wakeLock: wakeLockRef.current,
    recoveryConsumedRef,
    engine: engineRef.current,
  };
}

function useSessionEffects(
  controller: SessionController,
  engineSnapshot: EngineSnapshot,
  reportProblem: ReturnType<typeof useProblemChannel>["reportProblem"],
  wakeLock: WakeLockController | null,
) {
  useEffect(() => controller.attach(), [controller]);

  useEffect(() => {
    if (engineSnapshot.status === "failed") {
      reportProblem(problemOf("MODEL_LOAD_FAILED", { detail: engineSnapshot.error ?? undefined }));
    }
  }, [engineSnapshot.status, engineSnapshot.error, reportProblem]);

  useEffect(() => {
    if (!wakeLock) return;
    const onVisibility = () =>
      void wakeLock.handleVisibilityChange(document.visibilityState).catch(() => {});
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [wakeLock]);
}

/**
 * Creates the Engine, the stores and the SessionController once and subscribes
 * to their snapshots; exposes the projected device state.
 */
export function useSessionWiring(journal: DiagnosticsJournal | undefined) {
  const { transcriptStore, sessionStore, wakeLock, recoveryConsumedRef, engine } =
    useStoresAndEngine(journal);
  const engineSnapshot = useSyncExternalStore(engine.subscribe, engine.getSnapshot);

  const { problems, reportProblem, clearProblem, dismissLineProblem } = useProblemChannel(journal);

  // Built after `reportProblem`/`clearProblem` because their identity is
  // stable; a ref initialiser, not `useMemo`, because React may discard the
  // latter.
  const controllerRef = useRef<SessionController | null>(null);
  if (controllerRef.current === null) {
    controllerRef.current = new SessionController({
      engine,
      transcriptStore,
      sessionStore,
      wakeLock,
      onProblem: reportProblem,
      clearProblem,
    });
  }
  const controller = controllerRef.current;
  const session = useSyncExternalStore(controller.subscribe, controller.getSnapshot);

  const { recoveryCandidate, resolveRecovery } = useRecoveryOffer(
    sessionStore,
    controller,
    reportProblem,
    recoveryConsumedRef,
  );
  useSessionEffects(controller, engineSnapshot, reportProblem, wakeLock);

  const deviceState = projectDeviceState({
    engineStatus: engineSnapshot.status,
    session,
    recoveryOffered: recoveryCandidate !== null,
  });
  return {
    engine,
    engineSnapshot,
    controller,
    session,
    transcriptStore,
    sessionStore,
    recoveryConsumedRef,
    problems,
    reportProblem,
    dismissLineProblem,
    recoveryCandidate,
    resolveRecovery,
    deviceState,
    recording: deviceState === "recording",
  };
}

export type SessionWiring = ReturnType<typeof useSessionWiring>;
