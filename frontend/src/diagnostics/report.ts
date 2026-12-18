// No i18n import (`../trust/i18nBoundary.ts`): this is support text, English whatever the UI locale (KTD-E3).

import { buildStamp } from "./build";
import type { JournalEntry } from "./journal";
import { withoutPaths } from "./location";
import type { Problem } from "./problem";

interface ReportEnv {
  build: string;
  userAgent: string;
}

// Pure and English-only (KTD-E3). Head: title, build, code, severity, `context` as generic `key: value` lines in insertion
// order (no run-specific phrasing baked in here; that belongs to the caller that built the `Problem`), browser, `detail` if present.
// `env` defaults to this build and browser (`navigator` guarded: an error screen may render without one). Journal entries
// end the report; none, no section.
export function formatProblemReport(
  problem: Problem,
  journal: readonly JournalEntry[] = [],
  env: ReportEnv = {
    build: buildStamp,
    userAgent: typeof navigator === "object" ? navigator.userAgent : "unknown",
  },
): string {
  const lines: string[] = [
    "localRec report",
    `build: ${env.build}`,
    `code: ${problem.code}`,
    `severity: ${problem.severity}`,
  ];

  if (problem.context) {
    for (const [key, value] of Object.entries(problem.context)) {
      lines.push(`${key}: ${value}`);
    }
  }

  lines.push(`browser: ${env.userAgent}`);
  if (problem.detail) lines.push(`detail: ${withoutPaths(problem.detail)}`);

  if (journal.length > 0) {
    lines.push("--- diagnostics journal ---");
    for (const { offsetMs, code, detail } of journal) {
      lines.push(detail ? `+${offsetMs}ms ${code} ${detail}` : `+${offsetMs}ms ${code}`);
    }
  }

  return lines.join("\n");
}
