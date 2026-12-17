/**
 * The one type for a run-scoped failure. `severity` says which of three
 * display surfaces a code gets (full-screen takeover, degrade-in-place, or
 * a dismissible line). A shipped code is never renamed — it lives in bug
 * reports and support threads that outlive the build it was reported from.
 *
 * `ProblemCode` is an INVENTORY, not a design space: every entry has a real
 * call site that produces it, and every real error exit in the tree has an
 * entry here.
 *
 * This module deliberately has NO i18n import — see `../trust/i18nBoundary.ts`
 * for the enforced boundary. Copy lives only in the UI, keyed off `code`.
 */
import type { AudioDecodeErrorCode } from "../diarization/audioDecode";

export type ProblemSeverity = "fatal" | "degraded" | "notice";

/**
 * Every non-audio error exit in the inventory. Three of the four
 * `AudioDecodeErrorCode` values are adopted unchanged from `audioDecode.ts`
 * below rather than re-declared here, so the two can never drift apart. The
 * fourth, `AUDIO_RANGE_READ_FAILED`, is deliberately EXCLUDED — see the
 * `Exclude<...>` on `ProblemCode` below for why.
 */
type NonAudioProblemCode =
  | "MODEL_LOAD_FAILED"
  | "IMPORT_FAILED"
  | "APP_CRASHED"
  | "RECORDING_UNREADABLE"
  | "TRANSCRIPT_WRITE_FAILED"
  | "AUDIO_WRITE_FAILED"
  | "RANGE_FAILED"
  | "RANGE_EMPTY"
  | "DIARIZATION_SKIPPED"
  | "MIC_SILENT"
  | "ANNOTATION_BUSY"
  | "RECOVERY_SCAN_FAILED"
  | "UNEXPECTED_REJECTION"
  | "UNEXPECTED_ERROR"
  | "RECORD_START_FAILED"
  | "MEETING_START_FAILED";

/**
 * The complete, verified enumeration — see this file's header. 19 codes: 3
 * audio + 16 non-audio.
 *
 * `AUDIO_RANGE_READ_FAILED` is excluded on purpose: it is thrown mid-run for
 * a single range and caught per-range in `postHocRun.ts` — it never reaches
 * App as a failure of its own; only the `RANGE_FAILED` counter line does.
 * The code itself lives on UNRENAMED in `AudioDecodeErrorCode`; the first
 * failed range's diagnostic report rides along as the `detail` of
 * `RANGE_FAILED` — it is simply not a `Problem` of its own.
 */
export type ProblemCode =
  | Exclude<AudioDecodeErrorCode, "AUDIO_RANGE_READ_FAILED">
  | NonAudioProblemCode;

export interface Problem {
  /** Stable, machine-readable, survives versions. What a user reports. */
  readonly code: ProblemCode;
  readonly severity: ProblemSeverity;
  /** Technical detail (Error.message). Never transcript content, never a file name. */
  readonly detail?: string;
  /** Numbers for the copy ("2 of 23 ranges"). Never user data. */
  readonly context?: Readonly<Record<string, string | number>>;
}

/**
 * Fixes each code's severity — the inventory decides this, not the caller.
 * Also doubles as the compile-time completeness proof for `PROBLEM_CODES`
 * below: a `ProblemCode` missing from this object is a "Property missing"
 * type error, and a key that isn't a `ProblemCode` is a "not assignable"
 * type error. Neither direction can go stale silently.
 *
 * `AUDIO_RANGE_READ_FAILED` has no entry here: it is not a `ProblemCode` — see
 * the doc comment on `ProblemCode` above.
 */
const PROBLEM_SEVERITY: Record<ProblemCode, ProblemSeverity> = {
  AUDIO_EMPTY_FILE: "fatal",
  AUDIO_DECODE_REJECTED: "fatal",
  AUDIO_NO_AUDIO_TRACK: "fatal",
  MODEL_LOAD_FAILED: "fatal",
  IMPORT_FAILED: "fatal",
  APP_CRASHED: "fatal",
  RECORDING_UNREADABLE: "degraded",
  TRANSCRIPT_WRITE_FAILED: "degraded",
  AUDIO_WRITE_FAILED: "degraded",
  RANGE_FAILED: "degraded",
  DIARIZATION_SKIPPED: "degraded",
  RANGE_EMPTY: "notice",
  MIC_SILENT: "notice",
  ANNOTATION_BUSY: "notice",
  RECOVERY_SCAN_FAILED: "notice",
  UNEXPECTED_REJECTION: "notice",
  UNEXPECTED_ERROR: "notice",
  RECORD_START_FAILED: "notice",
  MEETING_START_FAILED: "notice",
};

/** Every code in the inventory, derived from `PROBLEM_SEVERITY` so it can never list a code that has no severity (or omit one that does). */
export const PROBLEM_CODES: readonly ProblemCode[] = Object.keys(PROBLEM_SEVERITY) as ProblemCode[];

export function severityFor(code: ProblemCode): ProblemSeverity {
  return PROBLEM_SEVERITY[code];
}

const SEVERITY_RANK: Record<ProblemSeverity, number> = { fatal: 2, degraded: 1, notice: 0 };

/**
 * Reports a run-scoped problem. Each call replaces whatever was there, so a
 * problem reported after the user dismissed the previous one shows again —
 * dismissal hides ONE message, not the channel. A sticky (higher- or
 * equal-severity) problem is not displaced by a lower one; everything else
 * follows newest-wins.
 */
export function supersedes(current: Problem | null, incoming: Problem): boolean {
  if (current === null) return true;
  return SEVERITY_RANK[incoming.severity] >= SEVERITY_RANK[current.severity];
}

/**
 * Builds a `Problem` — severity always comes from the inventory
 * (`severityFor`), never from the caller. `detail`/`context` are omitted
 * entirely (not left as `undefined` keys) when not supplied, so a
 * `problemOf(code)` and a hand-built `{ code, severity }` compare equal.
 */
export function problemOf(
  code: ProblemCode,
  extras?: { detail?: string; context?: Readonly<Record<string, string | number>> },
): Problem {
  return {
    code,
    severity: severityFor(code),
    ...(extras?.detail !== undefined ? { detail: extras.detail } : {}),
    ...(extras?.context !== undefined ? { context: extras.context } : {}),
  };
}

/**
 * Inserts `incoming` into `problems`, one entry per display surface. Three
 * surfaces, three rules:
 *
 * - **fatal** (`ErrorScreen`, full-screen takeover): at most one at a time —
 *   a new fatal problem replaces whichever fatal problem is already there,
 *   or is appended if there is none.
 * - **`DIARIZATION_SKIPPED`** (the stopped screen's speaker-unavailable
 *   line): also at most one, replace-or-append — a DELIBERATE carve-out from
 *   the severity→surface mapping below, since despite being `degraded`
 *   severity it never renders on the `RunStatus` line.
 * - **everything else** ("line problems", the `RunStatus` surface): if no
 *   current line entry exists, append. Otherwise replace it iff
 *   `supersedes(currentLine, incoming)`, and otherwise leave `problems`
 *   UNCHANGED — a non-sticky report against a sticky one is dropped, not
 *   queued.
 */
export function insertProblem(problems: readonly Problem[], incoming: Problem): readonly Problem[] {
  if (incoming.severity === "fatal") {
    const existing = fatalProblemOf(problems);
    return existing
      ? problems.map((p) => (p === existing ? incoming : p))
      : [...problems, incoming];
  }
  if (incoming.code === "DIARIZATION_SKIPPED") {
    const existing = diarizationProblemOf(problems);
    return existing
      ? problems.map((p) => (p === existing ? incoming : p))
      : [...problems, incoming];
  }
  const existing = lineProblemOf(problems);
  if (!existing) return [...problems, incoming];
  if (supersedes(existing, incoming)) return problems.map((p) => (p === existing ? incoming : p));
  return problems;
}

/** The at-most-one fatal entry (`ErrorScreen`'s full-screen takeover), or null. */
export function fatalProblemOf(problems: readonly Problem[]): Problem | null {
  return problems.find((p) => p.severity === "fatal") ?? null;
}

/** The at-most-one `RunStatus` line entry — non-fatal, non-`DIARIZATION_SKIPPED` — or null. */
export function lineProblemOf(problems: readonly Problem[]): Problem | null {
  return problems.find((p) => p.severity !== "fatal" && p.code !== "DIARIZATION_SKIPPED") ?? null;
}

/** The at-most-one `DIARIZATION_SKIPPED` entry (the stopped screen's speaker-unavailable line), or null. */
export function diarizationProblemOf(problems: readonly Problem[]): Problem | null {
  return problems.find((p) => p.code === "DIARIZATION_SKIPPED") ?? null;
}

/** Identity-based removal — for dismissal, where the caller holds the exact entry to clear. */
export function withoutProblem(problems: readonly Problem[], problem: Problem): readonly Problem[] {
  return problems.filter((p) => p !== problem);
}

/** Removes every entry with the given code — for the annotation reset (a fresh session invalidates any stale `DIARIZATION_SKIPPED`). */
export function withoutCode(problems: readonly Problem[], code: ProblemCode): readonly Problem[] {
  return problems.filter((p) => p.code !== code);
}
