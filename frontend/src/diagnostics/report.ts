/**
 * The generalized copy-paste report — every `Problem` gets one, not just an
 * audio decode failure. Generalizes `audioDiagnostics.ts`'s report HEAD
 * shape (title/build/code/severity/context/browser/detail) and reuses
 * `formatAudioFacts` as an appendix for the three `AUDIO_*` codes.
 *
 * No i18n import — same boundary as `problem.ts`: this is support text for a
 * bug report, deliberately English no matter the UI locale, enforced by
 * `../trust/i18nBoundary.ts`.
 */

import type { AudioDecodeErrorCode } from "../diarization/audioDecode";
import { type DiagnosticsInput, formatAudioFacts } from "../diarization/audioDiagnostics";
import type { Problem, ProblemCode } from "../session/problem";
import type { JournalEntry } from "./journal";

export interface ReportEnv {
  /** `src/diagnostics/build.ts`'s `buildStamp`. */
  build: string;
  userAgent: string;
}

/**
 * Exactly the three `AudioDecodeErrorCode` values that ARE a `ProblemCode`
 * (`../diarization/audioDecode.ts`) — `AUDIO_RANGE_READ_FAILED` is
 * deliberately excluded, see `problem.ts`'s `ProblemCode` doc comment.
 *
 * Derived from `AudioDecodeErrorCode` itself (not from a `ProblemCode`
 * string-prefix filter like `` `AUDIO_${string}` `` — that would also match
 * `AUDIO_WRITE_FAILED`, a persistence failure with no audio facts to show),
 * so the `Record` is a BIDIRECTIONAL completeness proof: a 5th
 * `AudioDecodeErrorCode` value missing here is a "property missing" type
 * error, and a stale entry no longer in `AudioDecodeErrorCode` is a "not
 * assignable" type error. Neither direction — silently gaining a code with no
 * appendix, or keeping one that no longer exists — can go unnoticed.
 */
type AudioProblemCode = Exclude<AudioDecodeErrorCode, "AUDIO_RANGE_READ_FAILED">;

const AUDIO_PROBLEM_CODES: Record<AudioProblemCode, true> = {
  AUDIO_EMPTY_FILE: true,
  AUDIO_DECODE_REJECTED: true,
  AUDIO_NO_AUDIO_TRACK: true,
};

function isAudioProblemCode(code: ProblemCode): code is keyof typeof AUDIO_PROBLEM_CODES {
  return code in AUDIO_PROBLEM_CODES;
}

/**
 * Assembles the report a user copies into a public issue. Pure — every fact
 * is passed in — and English-only regardless of the active UI locale (KTD-E3:
 * translation happens only in the UI, keyed off `problem.code`; this is
 * support text, meant to be compared and pasted across users the same way).
 *
 * Head: title, build, code, severity, then `context` as generic `key: value`
 * lines in the object's own insertion order (never run-specific phrasing
 * baked in here — that belongs to whichever caller built the `Problem`),
 * then browser, then `detail` only when present.
 *
 * `audio` is rendered as a `--- audio ---` appendix ONLY for the three
 * `AUDIO_*` codes (KTD-E4 — `AUDIO_RANGE_READ_FAILED`
 * is not a `ProblemCode` at all, see `problem.ts`); for any other code it is
 * accepted but ignored, so a caller that always has a `DiagnosticsInput`
 * handy doesn't need to guard the call site itself.
 *
 * `journal` entries end the report as a `--- diagnostics journal ---` section
 * (`docs/specs/diagnostics-journal.md`, criteria 7-8); none, no section.
 */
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
