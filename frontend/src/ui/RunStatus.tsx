/**
 * One persistent, dismissible status line for problems that happen DURING a
 * run, rendered alongside whatever screen is active rather than replacing it.
 * A run that keeps going while no longer saving is the failure this exists to
 * make impossible (R22).
 *
 * Fatal failures keep the full-screen path they already own (`ErrorScreen`,
 * `DeviceScreen`'s `fatalProblem`); this line is only for the "line problem"
 * surface (see `../diagnostics/problem.ts`'s `insertProblem`). Deliberately one
 * line, one state, dismissible: no queue, no severity ladder, no auto-dismiss
 * timer. A second problem replaces the first and un-dismisses the line.
 *
 * Copy and sticky/newest-wins precedence: this component derives the copy
 * (`t('problem.' + code)`, never passed in pre-localized); precedence is
 * decided upstream by `App.tsx`'s `insertProblem` — `RunStatus` itself has no
 * precedence logic, only rendering.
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
  /** Read when the copy button is clicked, so the copied report carries the entries so far. */
  journal?: Pick<DiagnosticsJournal, "entries">;
}) {
  if (!problem) return null;
  // The template literal's type is checked against `StringKey`'s union at
  // compile time (KTD-E3-adjacent guarantee) — a `ProblemCode` with no
  // matching `problem.<CODE>` table entry is a compile error here, not a
  // runtime fallback.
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
