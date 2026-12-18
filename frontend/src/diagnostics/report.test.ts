// Expected lines are written by hand from KTD-E4's head shape, never computed by the function under test,
// so a bug that reproduces itself in both places cannot hide.
import { describe, expect, it } from "vitest";
import type { Problem } from "./problem";
import { formatProblemReport } from "./report";

const env = { build: "a1b2c3d (2026-08-11)", userAgent: "Mozilla/5.0 Edg/141.0.0.0" };

describe("formatProblemReport", () => {
  it("renders the head: title, build, code, severity, browser", () => {
    const problem: Problem = { code: "ANNOTATION_BUSY", severity: "notice" };
    expect(formatProblemReport(problem, undefined, env)).toBe(
      [
        "localRec report",
        "build: a1b2c3d (2026-08-11)",
        "code: ANNOTATION_BUSY",
        "severity: notice",
        "browser: Mozilla/5.0 Edg/141.0.0.0",
      ].join("\n"),
    );
  });

  it("renders detail only when present, after browser", () => {
    const problem: Problem = {
      code: "RECOVERY_SCAN_FAILED",
      severity: "notice",
      detail: "NotFoundError: no handle",
    };
    expect(formatProblemReport(problem, undefined, env)).toBe(
      [
        "localRec report",
        "build: a1b2c3d (2026-08-11)",
        "code: RECOVERY_SCAN_FAILED",
        "severity: notice",
        "browser: Mozilla/5.0 Edg/141.0.0.0",
        "detail: NotFoundError: no handle",
      ].join("\n"),
    );
  });
});

describe("formatProblemReport", () => {
  it("renders context as generic key: value lines, in stable insertion order, between severity and browser", () => {
    const problem: Problem = {
      code: "RANGE_FAILED",
      severity: "degraded",
      context: { count: 2, total: 23 },
    };
    expect(formatProblemReport(problem, undefined, env)).toBe(
      [
        "localRec report",
        "build: a1b2c3d (2026-08-11)",
        "code: RANGE_FAILED",
        "severity: degraded",
        "count: 2",
        "total: 23",
        "browser: Mozilla/5.0 Edg/141.0.0.0",
      ].join("\n"),
    );
  });

  it("works with the dev build stamp", () => {
    const problem: Problem = { code: "MODEL_LOAD_FAILED", severity: "fatal" };
    expect(
      formatProblemReport(problem, undefined, { build: "dev", userAgent: "test-agent" }),
    ).toContain("build: dev");
  });
});
