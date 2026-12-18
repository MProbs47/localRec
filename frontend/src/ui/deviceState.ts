/**
 * `DeviceState` is a pure projection of engine status, session phase and the
 * recovery offer. The rules are ordered, first match wins: the ORDER is the
 * semantics. See ADR-0012.
 */

import type { EngineStatus } from "../engine/engine";
import type { SessionSnapshot } from "../session/sessionSnapshot";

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

  if (engineStatus === "failed") return "error";

  if (session.phase === "recording") return "recording";

  if (session.phase === "processing") return "importing";

  if (session.phase === "failed") return "error";

  if (recoveryOffered) return "recovery";

  if (engineStatus === "absent") return "idle";

  if (engineStatus === "downloading") return "downloading";

  if (session.phase === "finished") return "stopped";

  return "ready";
}

/** Not `canRecord`: model readiness is Engine's concern; the output-target check is not part of it. */
export function mayStart(deviceState: DeviceState): boolean {
  return deviceState === "ready" || deviceState === "stopped";
}

/** Already recording, or a folder is chosen (folder-first rule, KTD-M6). */
export function canRecord(input: {
  deviceState: DeviceState;
  recording: boolean;
  outputChosen: boolean;
}): boolean {
  const { deviceState, recording, outputChosen } = input;
  return (mayStart(deviceState) || deviceState === "recording") && (recording || outputChosen);
}

/** True for `idle`/`ready`/`stopped` only: a download, recording, import or recovery must not be interrupted by a reload. */
export function showsRestControls(deviceState: DeviceState): boolean {
  return deviceState === "idle" || deviceState === "ready" || deviceState === "stopped";
}
