/**
 * `formatProblemReport`'s expected lines are written out by hand from the
 * ticket's KTD-E4 head shape — never computed by calling the function under
 * test, so a bug that reproduces itself in both places cannot hide (same
 * discipline as `audioDiagnostics.test.ts`'s hand-built byte trees).
 */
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
  // The privacy invariant (AC): the report is pasted into a PUBLIC issue, so
  // it must never carry transcript content, a file name, an absolute path, or
  // a recording timestamp.
  //
  // `detail` and `context` are NOT exercised here with hostile values: both
  // are caller CONTRACTS (see their doc comments on `Problem` — "never
  // transcript content, never a file name" / "never user data"), rendered
  // verbatim on purpose (a `RANGE_FAILED` count, an `Error.message`) and not
  // scanned or filtered by this builder — the same posture the ticket names
  // explicitly for `detail`. What the builder DOES guarantee structurally,
  // and what this test proves: `DiagnosticsInput.cause` is never rendered at
  // all (only `formatAudioFacts`'s fixed field set is — see
  // `audioDiagnostics.ts`), and `fileExtension` is produced by the REAL
  // `fileExtensionOf` helper below, not a hand-rolled copy of the derivation
  // — that helper checks a CLOSED allowlist (see its own comment), so its
  // result can only ever be one of finitely many known extensions or
  // `undefined`, never free text. This test exercises it with a full,
  // multi-word, non-ASCII person's name to prove that directly.
  it("privacy invariant: transcript text, a full file name, an absolute path, and a recording timestamp never reach the output via the audio channel", () => {
    const transcriptText = "Ich kündige hiermit meinen Vertrag, sagte Herr Meier um 14:32 Uhr.";
    const fileNameWithPersonName = "Kündigungsgespräch Meier.mp4";
    const absolutePath = "/Users/example/Desktop/Aufnahmen/2026-08-11";
    const recordingTimestamp = "2026-08-11T14:32:07.000Z";

    const audio: DiagnosticsInput = {
      code: "AUDIO_DECODE_REJECTED",
      // A real risk, not a contrived one: a thrown Error's message routinely
      // embeds exactly this kind of detail (a failed read naming its path, a
      // decode failure quoting a timestamp). `cause` is accepted by the type
      // but never read by `formatAudioFacts`, so none of this may surface.
      cause: new Error(`${transcriptText} ${absolutePath} ${recordingTimestamp}`),
      // The REAL seam, not this test's own copy of the derivation:
      // `collectAudioDecodeDiagnostics` in production calls exactly this
      // helper on the blob's name.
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
