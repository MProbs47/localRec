/**
 * Speaker-labeled output (SD-2). Diarization is post-hoc: speaker labels
 * only exist after stop, so this is a full-write enrichment — it re-renders
 * the complete `.txt`/`.srt` from aligned segments — not the live
 * incremental `TxtWriter`/`SrtWriter` path. SD-3 fallback: segments whose
 * `speaker` is `null` render with no label, so an all-`null` transcript is
 * identical to the plain speaker-less output.
 */
import type { AlignedSegment } from "../diarization/align";
import { speakerLabel } from "../i18n/speakerLabel";
import { formatSrtCue, hasCueText } from "./srtWriter";

/**
 * Resolves a 0-based speaker index to its display name. Defaults to
 * "Sprecher N" ("speaker N"); a rename passes a custom map. Returning
 * `undefined` for a given index defers to the "Sprecher N" default for THAT
 * speaker only — `SessionController`'s per-run rename map uses this so it
 * never has to compute the generic label itself: `src/session/` is checked
 * (`trust/i18nBoundary.ts`) to import no UI copy, and the generic label is
 * exactly that.
 */
export type SpeakerNameResolver = (speaker: number) => string | undefined;

/**
 * A user-typed rename (SD-2) is free-form text, and both output shapes write
 * this prefix unescaped: in the `.txt`, an embedded newline would split one
 * speaker turn across lines it isn't; in the `.srt`, an embedded `\n\n`
 * would read as SRT's own cue-terminating blank line. Collapsing here, at
 * the one place both paths resolve the name, fixes both.
 */
function prefixFor(speaker: number | null, speakerName: SpeakerNameResolver): string {
  if (speaker === null) return "";
  const name = speakerName(speaker) ?? speakerLabel(speaker);
  return `${name.replace(/[\r\n]+/g, " ")}: `;
}

/**
 * The whole `.txt` as continuous reading text, grouped into one line per
 * speaker turn: consecutive same-speaker segments join with spaces under a
 * single "Name: …" prefix; a speaker change starts a new line. `null`-speaker
 * runs get a line with no prefix (SD-3), so an all-`null` transcript is exactly
 * the plain continuous text `formatTranscriptText` would produce.
 */
export function formatTranscriptTextWithSpeakers(
  segments: readonly AlignedSegment[],
  speakerName: SpeakerNameResolver = speakerLabel,
): string {
  const lines: string[] = [];
  let currentSpeaker: number | null | undefined;
  let currentText = "";

  const flush = () => {
    if (currentText.length > 0)
      lines.push(prefixFor(currentSpeaker as number | null, speakerName) + currentText);
  };

  for (const segment of segments) {
    const text = segment.text.trim();
    if (text.length === 0) continue;
    if (segment.speaker !== currentSpeaker) {
      flush();
      currentSpeaker = segment.speaker;
      currentText = text;
    } else {
      currentText += ` ${text}`;
    }
  }
  flush();
  return lines.join("\n");
}

/**
 * The whole `.srt`, one numbered cue per segment, each cue's text prefixed
 * with "Name: " (a `null` speaker → no prefix, identical to the plain cue).
 * Reuses `srtWriter.ts`'s pure `formatSrtCue` so timestamp/numbering rules
 * stay in one place.
 */
export function formatSrtWithSpeakers(
  segments: readonly AlignedSegment[],
  speakerName: SpeakerNameResolver = speakerLabel,
): string {
  return segments
    .filter(hasCueText)
    .map((segment, index) =>
      formatSrtCue(index + 1, {
        text: prefixFor(segment.speaker, speakerName) + segment.text.trim(),
        startMs: segment.startMs,
        endMs: segment.endMs,
      }),
    )
    .join("");
}
