import { t } from "../i18n";
import type { SessionRecord } from "../storage/sessionStore";
import { formatRecoveryDuration } from "./format";

export interface RecoveryScreenProps {
  recoveryCandidate: SessionRecord | null;
  onRecover: () => void;
  onDiscard: () => void;
}

/** The crash-recovery offer screen. */
export function RecoveryScreen({ recoveryCandidate, onRecover, onDiscard }: RecoveryScreenProps) {
  // Duration = last durable heartbeat minus session start.
  const durationMs = recoveryCandidate
    ? Math.max(0, recoveryCandidate.heartbeatAt - recoveryCandidate.createdAt)
    : 0;
  return (
    <div className="recovery">
      <p className="recovery__headline">
        {t("recovery.headline", { duration: formatRecoveryDuration(durationMs) })}
      </p>
      <div className="recovery__options">
        <button type="button" className="recovery__option" onClick={onRecover}>
          {t("recovery.resume")}
        </button>
        <button
          type="button"
          className="recovery__option recovery__option--ghost"
          onClick={onDiscard}
        >
          {t("recovery.discard")}
        </button>
      </div>
    </div>
  );
}
