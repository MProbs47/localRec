import { buildStamp } from "../diagnostics/build";
import type { DiagnosticsJournal } from "../diagnostics/journal";
import type { Problem } from "../diagnostics/problem";
import { formatProblemReport } from "../diagnostics/report";
import { t } from "../i18n";
import type { ImportPhase } from "../session/importPipeline";
import { CopyReportButton } from "./CopyReportButton";
import { formatElapsedShort } from "./format";
import { RecordingDots } from "./RecordingDots";

/** The four `idle`/`downloading`/`importing`/`error` screens, sharing the `first-run` CSS wrapper. */

/** The model load is user-initiated — nothing is fetched until this. */
export function IdleScreen({ onStartDownload }: { onStartDownload: () => void }) {
  return (
    <div className="first-run" data-status="idle">
      <p className="first-run__message">{t("firstRun.idleMessage")}</p>
      <button type="button" className="first-run__action" onClick={onStartDownload}>
        {t("firstRun.startDownload")}
      </button>
    </div>
  );
}

export function DownloadingScreen({ loadProgress }: { loadProgress: number }) {
  const mb = Math.round(loadProgress * 1500);
  return (
    <div className="first-run" data-status="downloading">
      <p className="first-run__message">{t("firstRun.downloadingMessage")}</p>
      <progress className="first-run__progress" value={loadProgress} max={1} />
      <p className="first-run__progress-label">
        {t("firstRun.downloadProgress", { mb, pct: Math.round(loadProgress * 100) })}
      </p>
    </div>
  );
}

/**
 * Whisper's long-form transcription reports no mid-inference progress (only
 * 0→1, see `whisperEngine.transcribe`), so a percentage bar would sit at 0 %
 * for the whole multi-minute run and read as hung. Show an honest signal
 * instead: the phase label, activity dots, and an elapsed timer that
 * actually moves.
 */
export function ImportingScreen({
  importPhase,
  importElapsedMs,
}: {
  /** Import progress phase (decode vs. transcribe) — read only while `deviceState === 'importing'`. */
  importPhase: ImportPhase;
  importElapsedMs: number;
}) {
  const label =
    importPhase === "decoding" ? t("firstRun.decodingLabel") : t("firstRun.transcribingLabel");
  return (
    <div className="first-run" data-status="importing">
      <p className="first-run__message">
        {label} <RecordingDots />
      </p>
      <p className="first-run__progress-label">
        {t("firstRun.elapsedSince", { elapsed: formatElapsedShort(importElapsedMs) })}
      </p>
      {importElapsedMs >= 90_000 && (
        <p className="first-run__progress-label first-run__progress-label--note">
          {t("firstRun.longRunningNote")}
        </p>
      )}
    </div>
  );
}

/**
 * The full-screen `ErrorScreen`, i.e. `App`'s `fatalProblem`
 * (`../diagnostics/problem.ts`). Every failure carries its code and the
 * copy-report affordance (`CopyReportButton`).
 *
 * Code + one line + one button is the whole visible surface — the screen
 * has room for about three lines, and the report has to leave the machine
 * through the clipboard for users whose organisation blocks DevTools.
 */
export function ErrorScreen({
  problem,
  onStartDownload,
  journal,
}: {
  problem: Problem | null;
  onStartDownload: () => void;
  journal?: Pick<DiagnosticsJournal, "entries">;
}) {
  // Defensive: `DeviceScreen` only routes here while `fatalProblemOf(problems)`
  // is non-null, so this should not happen in practice — mirrors the shape of
  // today's null-message case (an empty screen, not a crash).
  if (!problem) {
    return (
      <div className="first-run first-run--error" role="alert">
        <p className="first-run__message"></p>
        <p className="first-run__error-detail"></p>
      </div>
    );
  }

  const modelLoadFailed = problem.code === "MODEL_LOAD_FAILED";
  const headline = modelLoadFailed ? t("problem.MODEL_LOAD_FAILED") : t("problem.IMPORT_FAILED");

  // Checked inline (not through a separately-stored boolean) so TypeScript's
  // narrowing of `problem.code` survives into the ternary's "then" branch —
  // `problem.code` there is then exactly the 3-member audio union, which
  // `t(`problem.${problem.code}`)`'s template-literal type checks against
  // `StringKey` on its own, no cast needed (a cast here would silently
  // defeat the compile-time key check `RunStatus.tsx`'s own comment names).
  const message = modelLoadFailed
    ? (problem.detail ?? t("problem.MODEL_LOAD_FAILED"))
    : problem.code === "AUDIO_EMPTY_FILE" ||
        problem.code === "AUDIO_DECODE_REJECTED" ||
        problem.code === "AUDIO_NO_AUDIO_TRACK"
      ? t(`problem.${problem.code}`)
      : (problem.detail ?? t("error.importFailedDetailFallback"));

  return (
    <div className="first-run first-run--error" role="alert">
      <p className="first-run__message">{headline}</p>
      {/* Every error carries its raw, machine-readable code. */}
      <p className="first-run__error-code">{problem.code}</p>
      <p className="first-run__error-detail">{message}</p>
      <CopyReportButton
        report={() =>
          formatProblemReport(
            problem,
            { build: buildStamp, userAgent: navigator.userAgent },
            undefined,
            journal?.entries(),
          )
        }
      />
      {/* A transient model-download blip must not brick the session — offer
          a retry (only for model-load failures, not import errors). */}
      {modelLoadFailed && (
        <button type="button" className="first-run__action" onClick={onStartDownload}>
          {t("common.retry")}
        </button>
      )}
    </div>
  );
}
