/**
 * One dismissible status line for problems DURING a run, shown alongside the
 * active screen (R22: a run that keeps going while no longer saving must be
 * impossible). Fatal failures keep their full-screen path (`ErrorScreen`). One
 * line, one state: no queue, no severity ladder, no auto-dismiss; a second
 * problem replaces the first. Precedence is decided upstream (`insertProblem`).
 */

import { buildStamp } from "../diagnostics/build";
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
  // A `ProblemCode` with no `problem.<CODE>` table entry is a compile error
  // here (checked against `StringKey`), not a runtime fallback.
  const key: StringKey = `problem.${problem.code}`;
  const message = t(key, problem.context);
  return (
    <div className="run-status" role="status" aria-live="polite">
      <span className="run-status__message">{message}</span>
      {/* C-1: every error message carries its raw, machine-readable code —
          outside `.run-status__message` so App.test.tsx's word-identical
          textContent pin on that span stays untouched. */}
      <span className="run-status__code">{problem.code}</span>
      {problem.severity === "degraded" && (
        <CopyReportButton
          report={() =>
            formatProblemReport(
              problem,
              { build: buildStamp, userAgent: navigator.userAgent },
              undefined,
              journal?.entries(),
            )
          }
        />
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
