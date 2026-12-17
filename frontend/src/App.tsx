/**
 * The composition root. Builds the Engine, the TranscriptStore/SessionStore/
 * WakeLock and the SessionController once, projects device state from the
 * engine and session snapshots, holds only view state (mode, hints, the info
 * window, the timers, the recovery offer) and renders the device chrome.
 */
import { useEffect, useMemo, useState } from "react";
import { canCaptureSystemAudio } from "./audio/systemAudio";
import type { DiagnosticsJournal } from "./diagnostics/journal";
import { useLocale } from "./i18n/useLocale";
import { type Clock, systemClock } from "./runtime/clock";
import { StageView } from "./StageView";
import { DeviceFoot, DeviceHead } from "./ui/DeviceFrame";
import { InfoView } from "./ui/InfoView";
import { useRecordingActions } from "./useRecordingActions";
import { useRunClocks } from "./useRunClocks";
import { useSessionWiring } from "./useSessionWiring";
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
  const meetingAvailable = useMemo(() => canCaptureSystemAudio(), []);
  const wiring = useSessionWiring(journal);
  const { session, deviceState, recording } = wiring;
  const actions = useRecordingActions(wiring);
  const { elapsedMs, importElapsedMs, annotationElapsedMs } = useRunClocks({
    clock,
    phase: session.phase,
    recording,
    annotationStatus: session.annotation.status,
    importing: deviceState === "importing",
  });

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setInfoOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  return (
    <main className="device" data-state={deviceState}>
      <DeviceHead />
      <StageView
        wiring={wiring}
        actions={actions}
        journal={journal}
        meetingAvailable={meetingAvailable}
        infoOpen={infoOpen}
        importElapsedMs={importElapsedMs}
        annotationElapsedMs={annotationElapsedMs}
        onOpenInfo={() => setInfoOpen(true)}
      />
      <DeviceFoot
        deviceState={deviceState}
        modelReady={wiring.engineSnapshot.status === "ready"}
        session={session}
        mode={actions.mode}
        recording={recording}
        elapsedMs={elapsedMs}
      />
      {infoOpen && <InfoView onClose={() => setInfoOpen(false)} />}
    </main>
  );
}
