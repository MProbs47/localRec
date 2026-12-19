import { useEffect, useState } from "react";
import type { Problem } from "../diagnostics/problem";
import { t } from "../i18n";
import type { TranscriptStore } from "../output/transcriptStore";
import type { AnnotationState } from "../session/sessionController";
import type { SessionSnapshot } from "../session/sessionSnapshot";
import { formatElapsedShort } from "./format";
import { LiveTranscript } from "./LiveTranscript";
import { RecordingDots } from "./RecordingDots";
import { SpeakerView } from "./SpeakerView";

/**
 * Up to 8: AUTO structurally cannot resolve large circles, since its 10 %
 * speech-time floor (`minSpeakerShare`) folds every speaker holding less. A
 * stated count disables that floor, so for big meetings the chip is the ONLY
 * reliable path. Beyond 8, meeting audio is past what the embeddings separate.
 */
const SPEAKER_COUNT_CHOICES = [2, 3, 4, 5, 6, 7, 8] as const;

type CollectDownloads = (annotation: AnnotationState["status"]) => Promise<Map<string, Blob>>;

export interface StoppedScreenProps {
  store: TranscriptStore;
  session: SessionSnapshot;
  /** `detail` carries only the RAW error text; this component renders the fallback and the code. */
  annotationProblem: Problem | null;
  onAnnotate: () => void;
  onSpeakerCountChange: (count: number | null) => void;
  /**
   * Collects files the sink holds that never reached a real chosen folder (a
   * whole session on the OPFS `FallbackSink`, or a live mirror degraded to it,
   * R7); empty renders no section. Called again whenever `annotation` changes
   * (the `-sprecher.txt`/`.srt` files reach the SAME sink only after annotation) and after a speaker rename.
   * The argument is the annotation status that triggers a re-collection; an implementation may ignore it.
   */
  collectDownloads?: CollectDownloads;
  annotationElapsedMs?: number;
  /** SD-2: forwarded to `SpeakerView`; `App.tsx` wires it to `controller.renameSpeaker`. Optional so a caller without persistence (story/test) still renders. */
  onRenameSpeaker?: (speaker: number, name: string) => void;
}

/**
 * The post-recording/post-import finalize screen. Once annotation is done the
 * plain transcript is replaced by `SpeakerView`; on the SD-3 skip `aligned`
 * stays null and the plain transcript remains, no error. The speaker-count
 * chips are one shared row for first run, retry and correction: the user
 * usually KNOWS the count, and stating it removes that decision from clustering.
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
  const [renames, setRenames] = useState(0);
  const actionLabel =
    status === "skipped"
      ? t("stopped.retryDetection")
      : status === "done"
        ? t("stopped.reDetect")
        : t("stopped.detectSpeakers");

  return (
    <>
      <SaveStatusLine session={session} />
      <DownloadSection collectDownloads={collectDownloads} annotation={status} renames={renames} />
      {/* Hybrid timing: for live/meeting the diarization is on demand — the
          transcript is already saved; this button runs the slow speaker step
          when the user is ready. After a done run the same row stays available
          to re-run with a stated count (import auto-runs land here too). */}
      {status !== "running" && canRun && (
        <div className="annotation-controls">
          <fieldset className="annotation-count" aria-label={t("stopped.speakerCountAriaLabel")}>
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
          </fieldset>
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
        <SpeakerView
          segments={aligned}
          onRenameSpeaker={(speaker, name) => {
            onRenameSpeaker?.(speaker, name);
            // Re-collect: the fresh collect waits for the rewrite, so it carries the new name.
            setRenames((n) => n + 1);
          }}
        />
      ) : (
        <LiveTranscript store={store} />
      )}
    </>
  );
}

function SaveStatusLine({ session }: { session: SessionSnapshot }) {
  const saveFailed = session.saveFailed;
  const showHint =
    !session.finalizing &&
    !saveFailed &&
    session.annotation.canRun &&
    (session.annotation.status === "idle" || session.annotation.status === "skipped");
  return (
    /* The footer Steps list is aria-hidden, so this line is the accessible
       save signal. One element throughout: only role and text change, so a
       screen reader announces the transition from saving to saved. A known
       failure wins over finalizing. */
    <p className="stopped-status" role={saveFailed ? "alert" : "status"}>
      {saveStatusLabel(session)}
      {showHint && <span className="stopped-status__hint">{t("stopped.nextHint")}</span>}
    </p>
  );
}

function saveStatusLabel({ finalizing, saveFailed, output }: SessionSnapshot): string {
  if (saveFailed) return t("steps.saveFailed");
  if (finalizing) return t("steps.saving");
  if (output.isFallback) return t("stopped.savedFallback");
  if (output.name) return t("stopped.savedIn", { folder: output.name });
  return t("stopped.saved");
}

interface DownloadEntry {
  name: string;
  url: string;
}

/**
 * Own component for the object-URL lifecycle: create on every (re-)collect,
 * revoke the PREVIOUS batch on the next collect or on unmount.
 */
function DownloadSection({
  collectDownloads,
  annotation,
  renames,
}: {
  collectDownloads?: CollectDownloads;
  /** Re-run the collection on change: `-sprecher.*` files reach the SAME sink only once this is 'done'. */
  annotation: AnnotationState["status"];
  /** Re-run the collection after a rename; the old links stay until the new batch replaces them. */
  renames: number;
}) {
  const [entries, setEntries] = useState<DownloadEntry[]>([]);

  useEffect(() => {
    if (!collectDownloads) {
      setEntries([]);
      return;
    }
    void renames; // dependency only: a rename re-collects without remounting
    let cancelled = false;
    let createdUrls: string[] = [];
    void collectDownloads(annotation).then((files) => {
      if (cancelled) return;
      const next = Array.from(files, ([name, blob]) => ({ name, url: URL.createObjectURL(blob) }));
      createdUrls = next.map((entry) => entry.url);
      setEntries(next);
    });
    return () => {
      cancelled = true;
      // Revokes THIS effect run's own URLs (superseded collect, or unmount).
      createdUrls.forEach((url) => {
        URL.revokeObjectURL(url);
      });
    };
  }, [collectDownloads, annotation, renames]);

  if (entries.length === 0) return null;

  return (
    <fieldset className="download-section" aria-label={t("stopped.downloadsHeading")}>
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
    </fieldset>
  );
}
