// Expected lines are written by hand from KTD-E4's head shape, never computed by the function under test,
// so a bug that reproduces itself in both places cannot hide.
import { describe, expect, it } from "vitest";
import { type DiagnosticsInput, fileExtensionOf } from "../audio/audioDiagnostics";
import type { Problem } from "./problem";
import { formatProblemReport } from "./report";

const env = { build: "a1b2c3d (2026-08-11)", userAgent: "Mozilla/5.0 Edg/141.0.0.0" };

describe("formatProblemReport", () => {
  it("renders the head: title, build, code, severity, browser", () => {
    const problem: Problem = { code: "ANNOTATION_BUSY", severity: "notice" };
    expect(formatProblemReport(problem, env)).toBe(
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
    expect(formatProblemReport(problem, env)).toBe(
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
    expect(formatProblemReport(problem, env)).toBe(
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
    expect(formatProblemReport(problem, { build: "dev", userAgent: "test-agent" })).toContain(
      "build: dev",
    );
  });
});

describe("formatProblemReport", () => {
  describe("the audio appendix", () => {
    const audio: DiagnosticsInput = {
      code: "AUDIO_DECODE_REJECTED",
      cause: null,
      fileExtension: ".m4a",
      fileSize: 148_200_000,
      container: {
        container: "mp4",
        brand: "isom",
        audioChannels: 1,
        audioSampleRate: 48000,
        notes: [],
      },
    };

    it("is present for an AUDIO_* code, after a separator", () => {
      const problem: Problem = { code: "AUDIO_DECODE_REJECTED", severity: "fatal" };
      const report = formatProblemReport(problem, env, audio);
      expect(report).toContain("--- audio ---");
      expect(report).toContain("file: .m4a | 141.3 MB | (no MIME type)");
      expect(report).toContain("container: mp4 | brand isom | 1 ch @ 48000 Hz");
      const audioIndex = report.indexOf("--- audio ---");
      const browserIndex = report.indexOf("browser:");
      expect(audioIndex).toBeGreaterThan(browserIndex); // appendix comes after the head, not inside it
    });

    it("is absent for a non-audio code, even when audio input is supplied", () => {
      const problem: Problem = {
        code: "RANGE_FAILED",
        severity: "degraded",
        context: { count: 1, total: 10 },
      };
      const report = formatProblemReport(problem, env, audio);
      expect(report).not.toContain("--- audio ---");
      expect(report).not.toContain(".m4a");
    });

    it("is absent for an AUDIO_* code when no audio input is supplied", () => {
      const problem: Problem = { code: "AUDIO_EMPTY_FILE", severity: "fatal" };
      const report = formatProblemReport(problem, env);
      expect(report).not.toContain("--- audio ---");
    });
  });
});

describe("formatProblemReport", () => {
  // Privacy invariant: the report goes into a PUBLIC issue. `detail`/`context` are caller contracts (never
  // transcript content, file names or user data), rendered verbatim and not exercised here. What is proved:
  // `DiagnosticsInput.cause` is never rendered, and `fileExtensionOf` (a closed allowlist) yields only a known
  // extension or `undefined`, even for a full multi-word, non-ASCII person's name.
  it("privacy invariant: transcript text, a full file name, an absolute path, and a recording timestamp never reach the output via the audio channel", () => {
    const transcriptText = "Ich kündige hiermit meinen Vertrag, sagte Herr Meier um 14:32 Uhr.";
    const fileNameWithPersonName = "Kündigungsgespräch Meier.mp4";
    const absolutePath = "/Users/example/Desktop/Aufnahmen/2026-08-11";
    const recordingTimestamp = "2026-08-11T14:32:07.000Z";

    const audio: DiagnosticsInput = {
      code: "AUDIO_DECODE_REJECTED",
      // Real risk: a thrown Error's message routinely embeds a path or timestamp; `cause` is never read.
      cause: new Error(`${transcriptText} ${absolutePath} ${recordingTimestamp}`),
      // The production helper itself, not a copy of the derivation.
      fileExtension: fileExtensionOf(fileNameWithPersonName),
    };
    const problem: Problem = { code: "AUDIO_DECODE_REJECTED", severity: "fatal" };

    const report = formatProblemReport(problem, env, audio);

    for (const hostile of [
      transcriptText,
      fileNameWithPersonName,
      "Meier",
      "Kündigungsgespräch",
      absolutePath,
      recordingTimestamp,
    ]) {
      expect(report).not.toContain(hostile);
    }
    expect(report).toContain("file: .mp4");
  });
});
