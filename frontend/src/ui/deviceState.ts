/**
 * The device's visual states. `idle` is the pre-download landing (model load
 * is user-initiated, not automatic); `downloading` is the in-progress load;
 * `error` is a display variant of `downloading`. `stopped` doubles as the
 * post-recording AND post-import finalize screen — both are the same domain
 * fact: a finished transcription, ready to display. `importing` is the
 * decode + batch-transcribe progress screen for the file-import path.
 *
 * `DeviceState` is a pure projection, derived on every render from three
 * independent facts — engine load status, session phase, and whether a
 * crash-recovery candidate has been offered. The derivation below is an
 * ordered list of rules, first match wins — the ORDER is the semantics, not
 * just each individual condition.
 */

import type { EngineStatus } from "../engine/engine";
import type { SessionSnapshot } from "../session/sessionController";

export type DeviceState =
  | "idle"
  | "downloading"
  | "ready"
  | "recording"
  | "stopped"
  | "recovery"
  | "error"
  | "importing";

export function projectDeviceState(input: {
  engineStatus: EngineStatus;
  session: Pick<SessionSnapshot, "phase">;
  recoveryOffered: boolean;
}): DeviceState {
  const { engineStatus, session, recoveryOffered } = input;

  // 1. A dead engine always wins — unconditional, overrides even a live
  // recording or an open recovery offer.
  if (engineStatus === "failed") return "error";

  // 2. A recording in progress beats everything below it, including an
  // offered recovery.
  if (session.phase === "recording") return "recording";

  // 3. The transcription pipeline running (import decode/transcribe pass).
  if (session.phase === "processing") return "importing";

  // 4. An import that could not be read. Phase `'failed'` is import-exclusive
  // (see `sessionController.ts`'s sole `phase: 'failed'` publish).
  if (session.phase === "failed") return "error";

  // 5. A crash-recoverable session was found at mount — reached before all
  // else, even while the model is still downloading.
  if (recoveryOffered) return "recovery";

  // 6. No model loaded yet, and nothing above overrode it.
  if (engineStatus === "absent") return "idle";

  // 7. Model download in flight.
  if (engineStatus === "downloading") return "downloading";

  // 8. A finished transcription — recording ended or import ended, the same
  // domain fact either way (see header comment).
  if (session.phase === "finished") return "stopped";

  // 9. Otherwise: engine ready, nothing running, nothing to show — the
  // record/import/meeting landing.
  return "ready";
}

/** Whether the start/stop control may be used right now: already recording, or a folder is chosen (folder-first rule, KTD-M6). */
export function canRecord(input: {
  deviceState: DeviceState;
  recording: boolean;
  outputChosen: boolean;
}): boolean {
  const { deviceState, recording, outputChosen } = input;
  return (
    (deviceState === "ready" || deviceState === "stopped" || deviceState === "recording") &&
    (recording || outputChosen)
  );
}

/**
 * Whether the footer's rest controls (the "clear with refresh" button et al.)
 * show for this `deviceState`: true for exactly `'idle'`, `'ready'`,
 * `'stopped'`, and deliberately not during a download, recording, import or
 * recovery, none of which may be interrupted by a reload.
 */
export function showsRestControls(deviceState: DeviceState): boolean {
  return deviceState === "idle" || deviceState === "ready" || deviceState === "stopped";
}
