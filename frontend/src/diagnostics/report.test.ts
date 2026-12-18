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

describe("formatProblemReport: detail privacy", () => {
  it("replaces paths and URLs in the detail, keeping MIME types and the browser line", () => {
    const detail =
      "cause: Error: x /Users/someone/a.mp4 C:\\Users\\someone\\a.mp4 blob:https://h/1 file:///home/a.mp4\nfile: .mp4 | video/mp4";
    const problem: Problem = { code: "AUDIO_DECODE_REJECTED", severity: "fatal", detail };

    const report = formatProblemReport(problem, [], env);

    for (const secret of ["/Users", "someone", "C:\\", "blob:", "file://", "/home"]) {
      expect(report).not.toContain(secret);
    }
    expect(report).toContain("video/mp4");
    expect(report).toContain("browser: Mozilla/5.0");
  });
});
