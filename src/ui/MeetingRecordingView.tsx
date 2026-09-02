import { t } from '../i18n';
import { RecordingDots } from './RecordingDots';

/**
 * The record-only meeting's in-call screen. No live transcript (the meeting
 * isn't transcribed until after stop), just a calm "AUFNAHME LÄUFT"
 * ("recording in progress") with cumulative blinking dots. The VU meter
 * beside the panel shows the level.
 *
 * Both mic-silence paths (record and meeting) report the same `MIC_SILENT`
 * `Problem` through the unified error channel, shown on `RunStatus` — this
 * screen always renders the ordinary "recording in progress" hint.
 */
export function MeetingRecordingView() {
  return (
    <div className="meeting-recording" data-status="recording">
      <p className="meeting-recording__label">
        {t('meeting.recordingLabel')}
        <RecordingDots />
      </p>
      <p className="meeting-recording__hint">{t('meeting.recordingHint')}</p>
    </div>
  );
}
