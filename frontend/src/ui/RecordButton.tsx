/**
 * Must *punch through* the display frame: a `--bg` circle overlapping its
 * bottom-centre by half (geometry in theme.css). `processing` shows the stop
 * square WITHOUT `recording`: a play triangle would invite a press that does
 * nothing (parent keeps it `disabled`); `aria-*` follow `recording` alone.
 */
import { t } from "../i18n";
import { NextStepNumber, type NextStepTarget } from "./nextStep";

export interface RecordButtonProps {
  recording: boolean;
  processing?: boolean;
  disabled?: boolean;
  onClick: () => void;
  /** The "next step" cue; never shown on a disabled button. */
  cued?: boolean;
}

export function RecordButton({
  recording,
  processing = false,
  disabled = false,
  onClick,
  cued = false,
}: RecordButtonProps) {
  const cue: NextStepTarget | undefined = cued && !disabled ? "record" : undefined;
  return (
    <button
      type="button"
      className="record-button"
      onClick={onClick}
      disabled={disabled}
      data-next-step={cue}
      aria-pressed={recording}
      aria-label={recording ? t("record.stopLabel") : t("record.startLabel")}
    >
      <NextStepNumber step={cue} />
      <span className="record-button__ring">
        {recording || processing ? (
          <span className="record-button__square" />
        ) : (
          <span className="record-button__dot-outer">
            <span className="record-button__play" />
          </span>
        )}
      </span>
    </button>
  );
}
