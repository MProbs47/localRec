import type { SessionSnapshot } from "../session/sessionSnapshot";
import type { DeviceState } from "./deviceState";
import type { Mode } from "./ModeToggle";

/** The control the footer's active step points at (the "next step" cue). */
export type NextStepTarget = "model" | "folder" | "file" | "record";

/** Which control carries the "next step" cue; one cue at a time, or null. */
export function nextStepTarget(
  deviceState: DeviceState,
  mode: Mode,
  output: Pick<SessionSnapshot["output"], "chosen">,
): NextStepTarget | null {
  if (deviceState === "idle") return "model";
  if (deviceState !== "ready") return null;
  if (!output.chosen) return "folder";
  return mode === "import" ? "file" : "record";
}

const STEP_NUMBER: Record<NextStepTarget, string> = {
  model: "01",
  folder: "02",
  file: "03",
  record: "03",
};

/** The step number shown on the cued control; hidden from the accessible name. */
export function NextStepNumber({ step }: { step?: NextStepTarget | null }) {
  if (!step) return null;
  return (
    <span className="next-step__num" aria-hidden="true">
      {STEP_NUMBER[step]}
    </span>
  );
}
