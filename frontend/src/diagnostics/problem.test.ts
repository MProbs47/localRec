/**
 * Characterizes `supersedes` against the pre-U3 sticky rule in `App.tsx`'s
 * now-deleted `reportRunProblem` (see `problem.ts`'s own comment on
 * `supersedes` for the provenance) — these five cases are the old rule's
 * truth table, restated over `severity` instead of a `sticky` boolean.
 * `App.tsx`'s `reportProblem` delegates to `supersedes`/`insertProblem` here
 * directly now (plan 009b, U3 second half). Plus the two completeness
 * properties `PROBLEM_CODES` exists for: every code has a severity, and the
 * list has no duplicates.
 */
import { describe, expect, it } from "vitest";
import {
  diarizationProblemOf,
  fatalProblemOf,
  insertProblem,
  lineProblemOf,
  PROBLEM_CODES,
  type Problem,
  problemOf,
  severityFor,
  supersedes,
  withoutCode,
  withoutProblem,
} from "./problem";

function problem(severity: Problem["severity"]): Problem {
  return { code: "UNEXPECTED_REJECTION", severity };
}

describe("supersedes", () => {
  it("null current → incoming always wins", () => {
    expect(supersedes(null, problem("notice"))).toBe(true);
  });

  it("fatal displaces degraded", () => {
    expect(supersedes(problem("degraded"), problem("fatal"))).toBe(true);
  });

  it("notice does NOT displace degraded — the old sticky rule", () => {
    expect(supersedes(problem("degraded"), problem("notice"))).toBe(false);
  });

  it("degraded does not displace fatal", () => {
    expect(supersedes(problem("fatal"), problem("degraded"))).toBe(false);
  });

  it("equal severity → newest wins (incoming displaces)", () => {
    expect(supersedes(problem("notice"), problem("notice"))).toBe(true);
    expect(supersedes(problem("degraded"), problem("degraded"))).toBe(true);
    expect(supersedes(problem("fatal"), problem("fatal"))).toBe(true);
  });
});

describe("PROBLEM_CODES", () => {
  it("every code has a severity", () => {
    for (const code of PROBLEM_CODES) {
      expect(["fatal", "degraded", "notice"]).toContain(severityFor(code));
    }
  });

  it("has no duplicates", () => {
    expect(new Set(PROBLEM_CODES).size).toBe(PROBLEM_CODES.length);
  });

  // KTD-E2's RANGE_FAILED inventory row is explicit: "no code of its own,
  // folds into RANGE_FAILED" — AUDIO_RANGE_READ_FAILED is a real,
  // unrenamed AudioDecodeErrorCode (still thrown in fileRangeReader.ts, still
  // in diagnostics reports), it just never reaches App as an exit of its own.
  it("excludes AUDIO_RANGE_READ_FAILED — it folds into RANGE_FAILED's count instead of being its own code", () => {
    expect(PROBLEM_CODES).not.toContain("AUDIO_RANGE_READ_FAILED");
  });

  // 19 = 3 audio (AUDIO_EMPTY_FILE/AUDIO_DECODE_REJECTED/AUDIO_NO_AUDIO_TRACK)
  // + 16 non-audio. The code count and KTD-E2's inventory table's row count
  // were never the same number to begin with: the table's first row names
  // all three audio codes at once, so it has two fewer rows than there are
  // codes purely from that grouping. On top of that, the table predates
  // UNEXPECTED_ERROR (ticket 14's global `window.addEventListener('error',
  // ...)` backstop), which widens the gap further.
  it("has exactly 19 codes", () => {
    expect(PROBLEM_CODES.length).toBe(19);
  });
});

/**
 * `problemOf` — the pure `Problem` constructor. Severity comes from the
 * inventory (`severityFor`), never from the caller, and `detail`/`context`
 * are omitted entirely (not merely `undefined`) when not supplied.
 */
describe("problemOf", () => {
  it("fixes severity from the inventory", () => {
    expect(problemOf("MIC_SILENT").severity).toBe("notice");
    expect(problemOf("AUDIO_WRITE_FAILED").severity).toBe("degraded");
    expect(problemOf("APP_CRASHED").severity).toBe("fatal");
  });

  it("carries detail and context when given", () => {
    const problem = problemOf("RANGE_FAILED", { context: { count: 2, total: 5 } });
    expect(problem.context).toEqual({ count: 2, total: 5 });
    expect(problem.detail).toBeUndefined();

    const withDetail = problemOf("MODEL_LOAD_FAILED", { detail: "network error" });
    expect(withDetail.detail).toBe("network error");
  });

  it("omits detail/context keys entirely when not supplied", () => {
    const problem = problemOf("ANNOTATION_BUSY");
    expect("detail" in problem).toBe(false);
    expect("context" in problem).toBe(false);
  });
});

/**
 * `insertProblem` — one entry per display surface (fatal / DIARIZATION_SKIPPED
 * / the RunStatus "line"), characterizing today's `reportRunProblem` behavior
 * restated over the three-way severity split (see `supersedes`'s own comment).
 */
describe("insertProblem", () => {
  it("a fatal problem is appended when none exists yet", () => {
    const result = insertProblem([], problemOf("APP_CRASHED"));
    expect(result).toEqual([problemOf("APP_CRASHED")]);
  });

  it("fatal replaces the existing fatal entry — at most one fatal", () => {
    const first = problemOf("MODEL_LOAD_FAILED");
    const second = problemOf("IMPORT_FAILED");
    const result = insertProblem([first], second);
    expect(result).toEqual([second]);
  });

  it("a fatal problem does not disturb a coexisting line problem or DIARIZATION_SKIPPED entry", () => {
    const line = problemOf("MIC_SILENT");
    const skip = problemOf("DIARIZATION_SKIPPED");
    const fatal = problemOf("APP_CRASHED");
    const result = insertProblem([line, skip], fatal);
    expect(result).toEqual([line, skip, fatal]);
  });

  it("DIARIZATION_SKIPPED is appended when none exists yet, and coexists with a line problem", () => {
    const line = problemOf("MIC_SILENT");
    const skip = problemOf("DIARIZATION_SKIPPED");
    const result = insertProblem([line], skip);
    expect(result).toEqual([line, skip]);
  });

  it("DIARIZATION_SKIPPED coexists with a fatal problem too", () => {
    const fatal = problemOf("APP_CRASHED");
    const skip = problemOf("DIARIZATION_SKIPPED");
    const result = insertProblem([fatal], skip);
    expect(result).toEqual([fatal, skip]);
  });

  it("a second DIARIZATION_SKIPPED replaces the first — never the RunStatus surface", () => {
    const first = problemOf("DIARIZATION_SKIPPED", { detail: "first reason" });
    const second = problemOf("DIARIZATION_SKIPPED", { detail: "second reason" });
    const result = insertProblem([first], second);
    expect(result).toEqual([second]);
  });
});

describe("insertProblem", () => {
  it("a line problem is appended when no current line entry exists", () => {
    const result = insertProblem([], problemOf("RANGE_EMPTY", { context: { count: 1, total: 4 } }));
    expect(result).toEqual([problemOf("RANGE_EMPTY", { context: { count: 1, total: 4 } })]);
  });

  it("a degraded line problem is NOT displaced by a notice — the sticky characterization", () => {
    const degraded = problemOf("AUDIO_WRITE_FAILED");
    const notice = problemOf("UNEXPECTED_REJECTION", { context: { error: "irgendwas" } });
    const result = insertProblem([degraded], notice);
    // Dropped entirely — today a non-sticky report against a sticky one was
    // dropped, not queued.
    expect(result).toEqual([degraded]);
  });

  it("equal severity on the line surface: newest wins", () => {
    const first = problemOf("AUDIO_WRITE_FAILED");
    const second = problemOf("TRANSCRIPT_WRITE_FAILED");
    const result = insertProblem([first], second);
    expect(result).toEqual([second]);
  });

  it("a fatal problem displaces a notice on the line surface (severity rank)", () => {
    // Not a same-surface case — fatal always takes the FATAL slot, never the
    // line slot, so both entries end up coexisting rather than one replacing
    // the other.
    const notice = problemOf("MIC_SILENT");
    const fatal = problemOf("APP_CRASHED");
    const result = insertProblem([notice], fatal);
    expect(result).toEqual([notice, fatal]);
  });
});

describe("selectors", () => {
  it("fatalProblemOf finds the fatal entry, or null", () => {
    const fatal = problemOf("APP_CRASHED");
    expect(fatalProblemOf([problemOf("MIC_SILENT"), fatal])).toBe(fatal);
    expect(fatalProblemOf([problemOf("MIC_SILENT")])).toBeNull();
  });

  it("lineProblemOf finds the non-fatal, non-DIARIZATION_SKIPPED entry, or null", () => {
    const line = problemOf("MIC_SILENT");
    const result = lineProblemOf([
      problemOf("APP_CRASHED"),
      problemOf("DIARIZATION_SKIPPED"),
      line,
    ]);
    expect(result).toBe(line);
    expect(lineProblemOf([problemOf("APP_CRASHED"), problemOf("DIARIZATION_SKIPPED")])).toBeNull();
  });

  it("diarizationProblemOf finds the DIARIZATION_SKIPPED entry, or null", () => {
    const skip = problemOf("DIARIZATION_SKIPPED");
    expect(diarizationProblemOf([problemOf("MIC_SILENT"), skip])).toBe(skip);
    expect(diarizationProblemOf([problemOf("MIC_SILENT")])).toBeNull();
  });
});

describe("withoutProblem / withoutCode", () => {
  it("withoutProblem removes only the given entry, by identity", () => {
    const a = problemOf("MIC_SILENT");
    const b = problemOf("APP_CRASHED");
    expect(withoutProblem([a, b], a)).toEqual([b]);
  });

  it("withoutProblem leaves an equal-but-distinct object untouched (identity, not equality)", () => {
    const a = problemOf("MIC_SILENT");
    const lookalike = problemOf("MIC_SILENT");
    expect(withoutProblem([a], lookalike)).toEqual([a]);
  });

  it("withoutCode removes every entry with the given code", () => {
    const skip = problemOf("DIARIZATION_SKIPPED");
    const line = problemOf("MIC_SILENT");
    expect(withoutCode([skip, line], "DIARIZATION_SKIPPED")).toEqual([line]);
  });
});
