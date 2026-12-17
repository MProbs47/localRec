import { useCallback, useEffect, useState } from "react";
import type { DiagnosticsJournal } from "./diagnostics/journal";
import {
  insertProblem,
  lineProblemOf,
  type Problem,
  type ProblemCode,
  problemOf,
  withoutCode,
  withoutProblem,
} from "./diagnostics/problem";

/** The Problem channel: report, clear, dismiss, and catch global errors. */
export function useProblemChannel(journal: DiagnosticsJournal | undefined) {
  const [problems, setProblems] = useState<readonly Problem[]>([]);

  const reportProblem = useCallback(
    (p: Problem) => {
      journal?.append("PROBLEM_REPORTED", p.detail ? `${p.code} ${p.detail}` : p.code);
      setProblems((prev) => insertProblem(prev, p));
    },
    [journal],
  );

  const clearProblem = useCallback((code: ProblemCode) => {
    setProblems((prev) => withoutCode(prev, code));
  }, []);

  const dismissLineProblem = () =>
    setProblems((prev) => {
      const line = lineProblemOf(prev);
      return line ? withoutProblem(prev, line) : prev;
    });

  useEffect(() => {
    const onRejection = (event: PromiseRejectionEvent) => {
      const reason = event.reason;
      const message = reason instanceof Error ? reason.message : String(reason);
      reportProblem(problemOf("UNEXPECTED_REJECTION", { context: { error: message } }));
    };
    // Backstop for a synchronous throw outside the React tree (an event
    // handler before its first `await`, a timer callback, …). Render throws
    // never reach here: in React 19 a boundary-caught render throw goes to
    // onCaughtError (console only) and never fires a window `error` event,
    // so this and `APP_CRASHED` cover disjoint paths — one crash, one report.
    const onError = (event: ErrorEvent) => {
      const error = event.error;
      const message = error instanceof Error ? error.message : event.message;
      reportProblem(problemOf("UNEXPECTED_ERROR", { context: { error: message } }));
    };
    window.addEventListener("unhandledrejection", onRejection);
    window.addEventListener("error", onError);
    return () => {
      window.removeEventListener("unhandledrejection", onRejection);
      window.removeEventListener("error", onError);
    };
  }, [reportProblem]);

  return { problems, reportProblem, clearProblem, dismissLineProblem };
}
