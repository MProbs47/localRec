/**
 * One dismissible status line for problems DURING a run (R22: a run that keeps
 * going while no longer saving must be impossible). Fatal failures keep their
 * full-screen path. One line, one state: a second problem replaces the first
 * and un-dismisses the line. The copy comes from `t('problem.' + code)`, never
 * passed in pre-localized; precedence is decided upstream (`insertProblem`).
 */

import type { DiagnosticsJournal } from "../diagnostics/journal";
import type { Problem } from "../diagnostics/problem";
import { formatProblemReport } from "../diagnostics/report";
import { type StringKey, t } from "../i18n";
import { CopyReportButton } from "./CopyReportButton";

export function RunStatus({
  problem,
  onDismiss,
  journal,
}: {
  problem: Problem | null;
  onDismiss: () => void;
  journal?: Pick<DiagnosticsJournal, "entries">;
}) {
  if (!problem) return null;
  const key: StringKey = `problem.${problem.code}`;
  const message = t(key, problem.context);
  return (
    <div className="run-status" role="status" aria-live="polite">
      <span className="run-status__message">{message}</span>
      {/* C-1: raw code, outside the message span whose textContent App.test.tsx pins. */}
      <span className="run-status__code">{problem.code}</span>
      {problem.severity === "degraded" && (
        <CopyReportButton report={() => formatProblemReport(problem, journal?.entries())} />
      )}
      <button
        type="button"
        className="run-status__dismiss"
        onClick={onDismiss}
        aria-label={t("runStatus.dismissLabel")}
      >
        ×
      </button>
    </div>
  );
}
