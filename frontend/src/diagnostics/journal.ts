/**
 * The Diagnostics Journal (`docs/specs/diagnostics-journal.md`): a bounded,
 * in-memory list of faults that are not Problems. An instance is created and
 * injected, never a module-level singleton.
 */
import { fileAndPosition, isBareFileName, showsPathOrUrl } from "./location";

const JOURNAL_LIMIT = 200;
const DETAIL_LIMIT = 200;

const JOURNAL_CODES = [
  "PROBLEM_REPORTED",
  "DIARIZATION_WORKER_ERROR",
  "DIARIZATION_WORKER_REJECTION",
  "SPEAKER_PASS_STATS",
  "PCM_CHUNK_REJECTED",
  "MODEL_PREFETCH_FAILED",
  "MODEL_CACHE_UNAVAILABLE",
  "MODEL_CACHE_ENTRY_UNREADABLE",
  "MODEL_CACHE_STORE_REFUSED",
  "LIVE_WINDOW_SKIPPED",
  "TRANSCRIPTION_WORKER_ERROR",
  "TRANSCRIPTION_WORKER_REJECTION",
] as const;

type JournalCode = (typeof JOURNAL_CODES)[number];

export interface JournalEntry {
  code: JournalCode;
  detail: string;
  offsetMs: number;
}

export interface DiagnosticsJournal {
  append(code: string, detail?: string): void;
  /** Oldest first. */
  entries(): readonly JournalEntry[];
}

function isJournalCode(code: string): code is JournalCode {
  return (JOURNAL_CODES as readonly string[]).includes(code);
}

/**
 * One line of at most 200 characters (criteria 13-15). Per token: a location is shortened to
 * `file:line:column`; a token that still shows a directory or URL cuts the detail there; a bare
 * file name is dropped.
 */
function normalize(detail: string): string {
  const kept: string[] = [];
  for (const token of detail.split(/\s+/)) {
    if (token === "") continue;
    const shortened = fileAndPosition(token);
    if (showsPathOrUrl(shortened)) break;
    if (!isBareFileName(shortened)) kept.push(shortened);
  }
  return kept.join(" ").slice(0, DETAIL_LIMIT);
}

export function createDiagnosticsJournal(options: { now?: () => number } = {}): DiagnosticsJournal {
  const now = options.now ?? (() => performance.now());
  const start = now();
  const kept: JournalEntry[] = [];

  return {
    append(code, detail = "") {
      if (!isJournalCode(code)) return;
      const offsetMs = Math.max(0, Math.floor(now() - start));
      kept.push({ code, detail: normalize(detail), offsetMs });
      if (kept.length > JOURNAL_LIMIT) kept.shift();
    },
    entries: () => kept.slice(),
  };
}
