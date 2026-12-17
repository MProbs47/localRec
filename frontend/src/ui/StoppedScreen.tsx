import { useEffect, useState } from "react";
import type { Problem } from "../diagnostics/problem";
import { t } from "../i18n";
import type { TranscriptStore } from "../output/transcriptStore";
import type { SessionSnapshot } from "../session/sessionController";
import { formatElapsedShort } from "./format";
import { LiveTranscript } from "./LiveTranscript";
import { RecordingDots } from "./RecordingDots";
import { SpeakerView } from "./SpeakerView";

/**
 * The selectable known-speaker-counts. Up to 8 because AUTO structurally cannot
 * resolve large circles: its 10 % speech-time floor (`minSpeakerShare`) folds
 * every speaker holding less — with 7–8 people several always do. Stating the
 * count disables that floor, so for big meetings the chip is the ONLY reliable
 * path, not a convenience. Beyond 8, meeting audio (far mics, crosstalk) is
 * past what this embedding pipeline can separate honestly.
 */
const SPEAKER_COUNT_CHOICES = [2, 3, 4, 5, 6, 7, 8] as const;

export interface StoppedScreenProps {
  store: TranscriptStore;
  /**
   * The session aggregate's snapshot — this screen reads `.annotation` for
   * `aligned` (the speaker-labeled result, shows `SpeakerView` instead of the
   * plain `LiveTranscript`), `status` (the post-hoc annotate stage), `canRun`
   * (whether recorded audio is parked for on-demand diarization),
   * `speakerCount` (the user-stated count, null = automatic) and `ranges`
   * (completed-of-N while a ranged pass is running, null while idle).
   */
  session: SessionSnapshot;
  /**
   * The `DIARIZATION_SKIPPED` `Problem` when diarization was skipped because
   * it errored (not the empty-transcript case), or null on the clean/empty
   * skip. `detail` carries only the RAW error text; this component renders
   * the fallback and the code itself.
   */
  annotationProblem: Problem | null;
  /** Runs the on-demand diarization. */
  onAnnotate: () => void;
  onSpeakerCountChange: (count: number | null) => void;
  /**
   * Collects every file the session's sink is holding that never reached a
   * real chosen folder — either the whole session ran on the OPFS
   * `FallbackSink`, or a live-mirror `FileSystemAccessSink` degraded to it
   * mid-session (R7). `undefined`/an empty result renders no section at all.
   * Called again whenever `annotation` changes: the post-hoc
   * `-sprecher.txt`/`.srt` files are written to the SAME sink instance only
   * after annotation finishes, so a one-shot collection at stop would
   * silently miss them.
   */
  collectDownloads?: () => Promise<Map<string, Blob>>;
  /** How long the current speaker step has been running, in ms. */
  annotationElapsedMs?: number;
  /** SD-2: forwarded straight to `SpeakerView` — `App.tsx` wires it to `controller.renameSpeaker`, which rewrites the exported `-sprecher.*` files. Optional so a caller without persistence (e.g. a story/test) still renders. */
  onRenameSpeaker?: (speaker: number, name: string) => void;
}

/**
 * The post-recording/post-import finalize screen. Once the post-hoc
 * annotation is done, the plain transcript is replaced by the
 * speaker-labeled `SpeakerView`. While it runs, the plain transcript stays up
 * with a small progress line above it; on the SD-3 skip, `aligned` stays
 * null and the plain transcript simply remains — no error, no artifact.
 *
 * The speaker-count chips: the user usually KNOWS how many people spoke, and
 * saying so removes the count decision from the clustering. One shared row
 * for all three entry states — first run, retry, correction — the same
 * action with the same knob.
 */
export function StoppedScreen({
  store,
  session,
  annotationProblem,
  onAnnotate,
  onSpeakerCountChange,
  collectDownloads,
  annotationElapsedMs = 0,
  onRenameSpeaker,
}: StoppedScreenProps) {
  const { aligned, canRun, speakerCount, status } = session.annotation;
  const actionLabel =
    status === "skipped"
      ? t("stopped.retryDetection")
      : status === "done"
        ? t("stopped.reDetect")
        : t("stopped.detectSpeakers");

  return (
    <>
      <DownloadSection collectDownloads={collectDownloads} annotation={status} />
      {/* Hybrid timing: for live/meeting the diarization is on demand — the
          transcript is already saved; this button runs the slow speaker step
          when the user is ready. After a done run the same row stays available
          to re-run with a stated count (import auto-runs land here too). */}
      {status !== "running" && canRun && (
        <div className="annotation-controls">
          <div
            className="annotation-count"
            role="group"
            aria-label={t("stopped.speakerCountAriaLabel")}
          >
            <span className="annotation-count__label">
              {status === "done"
                ? t("stopped.correctSpeakerCount")
                : t("stopped.speakerCountLabel")}
            </span>
            <button
              type="button"
              className={`annotation-count__chip${speakerCount === null ? " annotation-count__chip--active" : ""}`}
              aria-pressed={speakerCount === null}
              onClick={() => onSpeakerCountChange(null)}
            >
              {t("stopped.autoChip")}
            </button>
            {SPEAKER_COUNT_CHOICES.map((n) => (
              <button
                key={n}
                type="button"
                className={`annotation-count__chip${speakerCount === n ? " annotation-count__chip--active" : ""}`}
                aria-pressed={speakerCount === n}
                onClick={() => onSpeakerCountChange(n)}
              >
                {n}
              </button>
            ))}
          </div>
          <button type="button" className="annotation-action" onClick={onAnnotate}>
            {actionLabel}
          </button>
        </div>
      )}
      {/* Ranged diarization gives an honest fraction — completed ranges of N —
          shown next to an elapsed clock, same shape as `ImportingScreen`: an
          honest signal that MOVES beats a percentage that cannot. */}
      {status === "running" && (
        <p className="annotation-status" role="status">
          {t("annotation.detecting")} <RecordingDots />
          {session.annotation.ranges && session.annotation.ranges.total > 0 && (
            <>
              {" "}
              {t("annotation.rangeProgress", {
                done: String(session.annotation.ranges.done),
                total: String(session.annotation.ranges.total),
              })}
            </>
          )}{" "}
          {t("firstRun.elapsedSince", { elapsed: formatElapsedShort(annotationElapsedMs) })}
        </p>
      )}
      {status === "skipped" && annotationProblem && (
        <p className="annotation-status annotation-status--error" role="alert">
          {t("stopped.detectionUnavailable", {
            error: annotationProblem.detail ?? t("annotation.unknownErrorFallback"),
          })}{" "}
          {/* C-1: every error carries its raw, machine-readable code. */}
          <span className="annotation-status__code">{annotationProblem.code}</span>
        </p>
      )}
      {aligned ? (
        <SpeakerView segments={aligned} onRenameSpeaker={onRenameSpeaker} />
      ) : (
        <LiveTranscript store={store} />
      )}
    </>
  );
}

/** One collected file, with its own object URL — created once per `collectDownloads()` resolution, revoked together (see the effect below). */
interface DownloadEntry {
  name: string;
  url: string;
}

/**
 * The end-of-session download affordance for whatever `collectDownloads`
 * hands back. Renders nothing while `collectDownloads` is absent or its
 * result is empty. A component of its own so the object-URL lifecycle —
 * create on every (re-)collect, revoke the PREVIOUS batch on the next
 * collect or on unmount — has one effect to own.
 */
function DownloadSection({
  collectDownloads,
  annotation,
}: {
  collectDownloads?: () => Promise<Map<string, Blob>>;
  /**
   * How far the speaker step has got, when a ranged pass is running. `total`
   * is the recording's range count, `done` the ranges finished. `null` while
   * nothing is running, or when the count is not known yet.
   */
  annotationRanges?: { done: number; total: number } | null;
  /** How long the current speaker step has been running, in ms. */
  annotationElapsedMs?: number;
  /** Re-run the collection whenever this changes — `writeSpeakerTranscripts` (App.tsx) adds the `-sprecher.*` files to the SAME sink only once this reaches 'done'. */
  annotation: "idle" | "running" | "done" | "skipped";
}) {
  const [entries, setEntries] = useState<DownloadEntry[]>([]);

  useEffect(() => {
    if (!collectDownloads) {
      setEntries([]);
      return;
    }
    let cancelled = false;
    let createdUrls: string[] = [];
    void collectDownloads().then((files) => {
      if (cancelled) return;
      const next = Array.from(files, ([name, blob]) => ({ name, url: URL.createObjectURL(blob) }));
      createdUrls = next.map((entry) => entry.url);
      setEntries(next);
    });
    return () => {
      cancelled = true;
      // Revokes THIS effect run's own URLs — either superseded by a fresh
      // collect (annotation changed) or the screen unmounting (a new
      // recording/import started, or the user navigated away).
      createdUrls.forEach((url) => {
        URL.revokeObjectURL(url);
      });
    };
  }, [collectDownloads, annotation]);

  if (entries.length === 0) return null;

  return (
    <div className="download-section" role="group" aria-label={t("stopped.downloadsHeading")}>
      <p className="download-section__note">{t("stopped.downloadsNote")}</p>
      <div className="download-section__list">
        {entries.map((entry) => (
          <a
            key={entry.name}
            className="download-section__link"
            href={entry.url}
            download={entry.name}
          >
            {entry.name}
          </a>
        ))}
      </div>
    </div>
  );
}
