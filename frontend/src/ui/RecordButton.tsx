/**
 * Must *punch through* the display frame: a `--bg` circle overlapping its
 * bottom-centre by half (geometry in theme.css). `processing` shows the stop
 * square WITHOUT `recording`: a play triangle would invite a press that does
 * nothing (parent keeps it `disabled`); `aria-*` follow `recording` alone.
 */
import { t } from "../i18n";

export interface RecordButtonProps {
  recording: boolean;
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
