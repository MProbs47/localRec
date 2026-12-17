/** SD-2: post-hoc full re-render of `.txt`/`.srt`. SD-3: a `null` speaker renders with no label. */
import type { AlignedSegment } from "../diarization/align";
import { speakerLabel } from "../i18n/speakerLabel";
import { formatSrtCue, hasCueText } from "./srtWriter";

/** `undefined` defers to the default label for that speaker only: `src/session/` must import no UI copy (`trust/i18nBoundary.ts`). */
export type SpeakerNameResolver = (speaker: number) => string | undefined;

/** A rename is free-form and written unescaped: a newline would split a `.txt` turn, `\n\n` would end an `.srt` cue. */
function prefixFor(speaker: number | null, speakerName: SpeakerNameResolver): string {
  if (speaker === null) return "";
  const name = speakerName(speaker) ?? speakerLabel(speaker);
  return `${name.replace(/[\r\n]+/g, " ")}: `;
}

/** One line per speaker turn; an all-`null` transcript equals `formatTranscriptText`. */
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

/** Reuses `formatSrtCue` so timestamp/numbering rules stay in one place. */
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
