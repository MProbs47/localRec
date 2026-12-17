/**
 * The journal section of the copy-paste report
 * (`docs/specs/diagnostics-journal.md`, criteria 7, 8 and 16). Expected lines
 * are written out by hand.
 */
import { describe, expect, it } from "vitest";
import type { DiagnosticsInput } from "../diarization/audioDiagnostics";
import type { Problem } from "../session/problem";
import { createDiagnosticsJournal } from "./journal";
import { formatProblemReport } from "./report";

const env = { build: "a1b2c3d (2026-08-11)", userAgent: "Mozilla/5.0 Edg/141.0.0.0" };
const problem: Problem = { code: "ANNOTATION_BUSY", severity: "notice" };
const head = [
  "localRec report",
  "build: a1b2c3d (2026-08-11)",
  "code: ANNOTATION_BUSY",
  "severity: notice",
  "browser: Mozilla/5.0 Edg/141.0.0.0",
];

describe("formatProblemReport: diagnostics journal section", () => {
  it("ends with the entries in order, each with offset, code and detail", () => {
    const entries = [
      { code: "LIVE_WINDOW_SKIPPED", detail: "decoder busy", offsetMs: 11 },
      { code: "PCM_CHUNK_REJECTED", detail: "", offsetMs: 1500 },
    ] as const;

    expect(formatProblemReport(problem, env, undefined, entries)).toBe(
      [
        ...head,
        "--- diagnostics journal ---",
        "+11ms LIVE_WINDOW_SKIPPED decoder busy",
        "+1500ms PCM_CHUNK_REJECTED",
      ].join("\n"),
    );
  });

  it("is byte-identical to today's report when there are no entries", () => {
    expect(formatProblemReport(problem, env, undefined, [])).toBe(head.join("\n"));
    expect(formatProblemReport(problem, env, undefined, [])).toBe(
      formatProblemReport(problem, env),
    );
  });

  it("puts the section after the audio appendix", () => {
    const audio: DiagnosticsInput = { code: "AUDIO_EMPTY_FILE", cause: new Error("empty") };
    const audioProblem: Problem = { code: "AUDIO_EMPTY_FILE", severity: "degraded" };
    const entries = [{ code: "MODEL_PREFETCH_FAILED", detail: "offline", offsetMs: 3 }] as const;

    const lines = formatProblemReport(audioProblem, env, audio, entries).split("\n");

    expect(lines.indexOf("--- audio ---")).toBeGreaterThan(-1);
    expect(lines.indexOf("--- diagnostics journal ---")).toBeGreaterThan(
      lines.indexOf("--- audio ---"),
    );
    expect(lines.at(-1)).toBe("+3ms MODEL_PREFETCH_FAILED offline");
  });
});

describe("formatProblemReport: privacy of the journal section", () => {
  function lastLine(detail: string): string {
    const journal = createDiagnosticsJournal({ now: () => 0 });
    journal.append("MODEL_CACHE_STORE_REFUSED", detail);
    return formatProblemReport(problem, env, undefined, journal.entries()).split("\n").at(-1) ?? "";
  }

  it("keeps a shortened source location and cuts the line where a URL shows", () => {
    expect(lastLine("failed in /opt/app/cache.js:4:2 during put https://h/models/a.onnx")).toBe(
      "+0ms MODEL_CACHE_STORE_REFUSED failed in cache.js:4:2 during put",
    );
  });

  it.each([
    ["a POSIX path", "read /home/someone/recordings/talk.webm failed"],
    ["a Windows path", "read C:\\Users\\someone\\talk.webm failed"],
    ["an https URL", "fetch https://h/a.onnx failed"],
    ["a localhost URL", "fetch http://localhost:5173/models/a.onnx failed"],
    ["a blob URL", "revoke blob:https://h/0f1e-22 failed"],
    ["a file URL", "open file:///C:/Users/someone/talk.webm failed"],
    ["a bare file name", "open talk.webm failed"],
  ])("shows no directory, no URL and no file name for %s", (_name, detail) => {
    const line = lastLine(detail);

    expect(line).not.toMatch(/[/\\]|:\/\/|talk|onnx|someone/);
    expect(line.startsWith("+0ms MODEL_CACHE_STORE_REFUSED ")).toBe(true);
  });
});
