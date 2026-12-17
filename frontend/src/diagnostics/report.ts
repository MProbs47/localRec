// No i18n import (`../trust/i18nBoundary.ts`): this is support text, English whatever the UI locale (KTD-E3).

import type { AudioDecodeErrorCode } from "../audio/audioDecode";
import { type DiagnosticsInput, formatAudioFacts } from "../audio/audioDiagnostics";
import type { JournalEntry } from "./journal";
import type { Problem, ProblemCode } from "./problem";

export interface ReportEnv {
  build: string;
  userAgent: string;
}

// The `AudioDecodeErrorCode` values that are a `ProblemCode` (not `AUDIO_RANGE_READ_FAILED`). Derived from that
// type, not an `AUDIO_${string}` prefix (which would match `AUDIO_WRITE_FAILED`), so the Record proves completeness both ways.
type AudioProblemCode = Exclude<AudioDecodeErrorCode, "AUDIO_RANGE_READ_FAILED">;

const AUDIO_PROBLEM_CODES: Record<AudioProblemCode, true> = {
  AUDIO_EMPTY_FILE: true,
  AUDIO_DECODE_REJECTED: true,
  AUDIO_NO_AUDIO_TRACK: true,
};

function isAudioProblemCode(code: ProblemCode): code is keyof typeof AUDIO_PROBLEM_CODES {
  return code in AUDIO_PROBLEM_CODES;
}

// Pure and English-only (KTD-E3). Head: title, build, code, severity, `context` as generic `key: value` lines in insertion
// order (no run-specific phrasing baked in here; that belongs to the caller that built the `Problem`), browser, `detail` if present.
// The `--- audio ---` appendix is only for the three AUDIO_* codes (KTD-E4) and ignored otherwise, so callers
// need not guard. Journal entries end the report; none, no section.
export function formatProblemReport(
  problem: Problem,
  env: ReportEnv,
  audio?: DiagnosticsInput,
  journal: readonly JournalEntry[] = [],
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
  if (problem.detail) lines.push(`detail: ${problem.detail}`);

  if (audio && isAudioProblemCode(problem.code)) {
    lines.push("--- audio ---");
    lines.push(...formatAudioFacts(audio));
  }

  if (journal.length > 0) {
    lines.push("--- diagnostics journal ---");
    for (const { offsetMs, code, detail } of journal) {
      lines.push(detail ? `+${offsetMs}ms ${code} ${detail}` : `+${offsetMs}ms ${code}`);
    }
  }

  return lines.join("\n");
}
