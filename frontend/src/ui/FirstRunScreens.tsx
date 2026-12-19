import type { DiagnosticsJournal } from "../diagnostics/journal";
import type { Problem } from "../diagnostics/problem";
import { formatProblemReport } from "../diagnostics/report";
import { t } from "../i18n";
import type { ImportPhase } from "../session/importPipeline";
import { CopyReportButton } from "./CopyReportButton";
import { formatElapsedShort } from "./format";
import { NextStepNumber, type NextStepTarget } from "./nextStep";
import { RecordingDots } from "./RecordingDots";

/** The model load is user-initiated — nothing is fetched until this. */
export function IdleScreen({
  onStartDownload,
  nextStep,
}: {
  onStartDownload: () => void;
  nextStep?: NextStepTarget | null;
}) {
  const cue: NextStepTarget | undefined = nextStep === "model" ? "model" : undefined;
  return (
    <div className="first-run" data-status="idle">
      <p className="first-run__message">{t("firstRun.idleMessage")}</p>
      <button
        type="button"
        className="first-run__action"
        onClick={onStartDownload}
        data-next-step={cue}
      >
        <NextStepNumber step={cue} />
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
 * Whisper reports no mid-inference progress (only 0→1), so no percentage bar:
 * phase label, activity dots, completed Ranges of N (real callbacks only) and a
 * moving elapsed timer.
 */
export function ImportingScreen({
  importPhase,
  importElapsedMs,
  ranges,
}: {
  importPhase: ImportPhase;
  importElapsedMs: number;
  ranges?: { done: number; total: number } | null;
}) {
  const label =
    importPhase === "decoding" ? t("firstRun.decodingLabel") : t("firstRun.transcribingLabel");
  return (
    <div className="first-run" data-status="importing">
      <p className="first-run__message">
        {label} <RecordingDots />
      </p>
      <p className="first-run__progress-label">
        {ranges && ranges.total > 0 && (
          <>
            {t("annotation.rangeProgress", {
              done: String(ranges.done),
              total: String(ranges.total),
            })}{" "}
          </>
        )}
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
 * Code + one line + one button is the whole surface: the screen has room for
 * about three lines, and the report must leave through the clipboard for users
 * whose organisation blocks DevTools.
 */
export function ErrorScreen({
  problem,
  onStartDownload,
  onBack,
  engineFailed = false,
  journal,
}: {
  problem: Problem | null;
  onStartDownload: () => void;
  onBack?: () => void;
  engineFailed?: boolean;
  journal?: Pick<DiagnosticsJournal, "entries">;
}) {
  // Defensive: `DeviceScreen` routes here only with a non-null `fatalProblem`;
  // an empty screen, not a crash, if that ever fails.
  if (!problem) {
    return (
      <div className="first-run first-run--error" role="alert">
        <p className="first-run__message"></p>
        <p className="first-run__error-detail"></p>
      </div>
    );
  }

  const modelLoadFailed = problem.code === "MODEL_LOAD_FAILED";
  const retry = modelLoadFailed || engineFailed;
  const headline = modelLoadFailed ? t("problem.MODEL_LOAD_FAILED") : t("problem.IMPORT_FAILED");

  // Checked inline, not via a stored boolean, so TS narrowing of `problem.code`
  // survives into the ternary; a cast there would silently defeat the
  // compile-time `t()` key check.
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
      <CopyReportButton report={() => formatProblemReport(problem, journal?.entries())} />
      {/* Retry while the model load is failed, otherwise back to ready. */}
      <button
        type="button"
        className="first-run__action"
        onClick={retry ? onStartDownload : onBack}
      >
        {retry ? t("common.retry") : t("error.back")}
      </button>
    </div>
  );
}
