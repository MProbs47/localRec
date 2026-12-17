/**
 * The record button. It must *punch through* the display frame, not sit on
 * top of it: the outer element is a `--bg`-coloured circle absolutely
 * positioned at the bottom-centre of the display, overlapping it by half.
 * Geometry/colour lives in theme.css; this component owns the structure and
 * the symbol swap (play triangle idle, red square recording/processing).
 *
 * `processing` shows the stop square WITHOUT `recording` being true: while an
 * imported file is being decoded/transcribed, a play triangle would invite a
 * press that does nothing (the parent keeps the button `disabled`
 * throughout). `aria-pressed`/`aria-label` follow `recording` alone.
 *
 * Click handling and `disabled` logic live in the parent (App.tsx).
 */
import { t } from "../i18n";

export interface RecordButtonProps {
  recording: boolean;
  /** Audio is being worked on without a recording running (import decode/transcribe) — shows the stop symbol, changes nothing else. */
  processing?: boolean;
  disabled?: boolean;
  onClick: () => void;
}

export function RecordButton({
  recording,
  processing = false,
  disabled = false,
  onClick,
}: RecordButtonProps) {
  return (
    <button
      type="button"
      className="record-button"
      onClick={onClick}
      disabled={disabled}
      aria-pressed={recording}
      aria-label={recording ? t("record.stopLabel") : t("record.startLabel")}
    >
      <span className="record-button__ring">
        {recording || processing ? (
          // Running: red rounded square = stop (§5)
          <span className="record-button__square" />
        ) : (
          // Idle: black circle with a red play triangle inside it
          <span className="record-button__dot-outer">
            <span className="record-button__play" />
          </span>
        )}
      </span>
    </button>
  );
}
