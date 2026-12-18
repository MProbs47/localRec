// A shipped code is never renamed: it lives in bug reports. `severity` picks the surface (fatal takeover,
// degraded in place, dismissible notice). `ProblemCode` is an inventory: every entry has a real call site and
// every real error exit has an entry. No i18n import (`../trust/i18nBoundary.ts`): copy lives in the UI, keyed off `code`.
import type { AudioDecodeErrorCode } from "../audio/audioDecode";

export type ProblemSeverity = "fatal" | "degraded" | "notice";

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
  | "MIC_ENDED"
  | "SYSTEM_AUDIO_ENDED"
  | "ANNOTATION_BUSY"
  | "RECOVERY_SCAN_FAILED"
  | "RECOVERY_FAILED"
  | "UNEXPECTED_REJECTION"
  | "UNEXPECTED_ERROR"
  | "RECORD_START_FAILED"
  | "MEETING_START_FAILED";

// `AUDIO_RANGE_READ_FAILED` is excluded on purpose: `postHocRun.ts` catches it per range, so it only surfaces as the
// `RANGE_FAILED` counter, whose `detail` carries the first failed range's report.
export type ProblemCode =
  | Exclude<AudioDecodeErrorCode, "AUDIO_RANGE_READ_FAILED">
  | NonAudioProblemCode;

export interface Problem {
  /** Stable across versions; what a user reports. */
  readonly code: ProblemCode;
  readonly severity: ProblemSeverity;
  /** Technical detail (Error.message). Never transcript content, never a file name. */
  readonly detail?: string;
  /** Numbers for the copy ("2 of 23 ranges"). Never user data. */
  readonly context?: Readonly<Record<string, string | number>>;
}

// The inventory fixes severity, not the caller; its type is also the compile-time completeness proof for `PROBLEM_CODES`.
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
  MIC_ENDED: "degraded",
  SYSTEM_AUDIO_ENDED: "degraded",
  RANGE_FAILED: "degraded",
  DIARIZATION_SKIPPED: "degraded",
  RANGE_EMPTY: "notice",
  MIC_SILENT: "notice",
  ANNOTATION_BUSY: "notice",
  RECOVERY_SCAN_FAILED: "notice",
  RECOVERY_FAILED: "notice",
  UNEXPECTED_REJECTION: "notice",
  UNEXPECTED_ERROR: "notice",
  RECORD_START_FAILED: "notice",
  MEETING_START_FAILED: "notice",
};

export const PROBLEM_CODES: readonly ProblemCode[] = Object.keys(PROBLEM_SEVERITY) as ProblemCode[];

export function severityFor(code: ProblemCode): ProblemSeverity {
  return PROBLEM_SEVERITY[code];
}

const SEVERITY_RANK: Record<ProblemSeverity, number> = { fatal: 2, degraded: 1, notice: 0 };

// Newest wins unless the current problem has higher severity (sticky); dismissal hides one message, not the channel.
export function supersedes(current: Problem | null, incoming: Problem): boolean {
  if (current === null) return true;
  return SEVERITY_RANK[incoming.severity] >= SEVERITY_RANK[current.severity];
}

// `detail`/`context` are omitted, not `undefined`, so `problemOf(code)` equals a hand-built `{ code, severity }`.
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

// One fatal at most (ErrorScreen). `DIARIZATION_SKIPPED` also at most one: a deliberate carve-out, as it is degraded
// yet never on `RunStatus`. Every other problem is the `RunStatus` line, replaced iff `supersedes`, else dropped, not queued.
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

export function fatalProblemOf(problems: readonly Problem[]): Problem | null {
  return problems.find((p) => p.severity === "fatal") ?? null;
}

export function lineProblemOf(problems: readonly Problem[]): Problem | null {
  return problems.find((p) => p.severity !== "fatal" && p.code !== "DIARIZATION_SKIPPED") ?? null;
}

export function diarizationProblemOf(problems: readonly Problem[]): Problem | null {
  return problems.find((p) => p.code === "DIARIZATION_SKIPPED") ?? null;
}

export function withoutProblem(problems: readonly Problem[], problem: Problem): readonly Problem[] {
  return problems.filter((p) => p !== problem);
}

// Annotation reset: a fresh session invalidates a stale `DIARIZATION_SKIPPED`.
export function withoutCode(problems: readonly Problem[], code: ProblemCode): readonly Problem[] {
  return problems.filter((p) => p.code !== code);
}
