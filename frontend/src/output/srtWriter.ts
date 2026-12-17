/**
 * Turns finalized transcript segments into the `.srt` output — numbered,
 * timestamped cues appended incrementally through `fileSink` as each
 * segment finalizes. `formatSrtCue`/`formatSrt` are pure and unit-testable
 * without any `AppendableFile`; `SrtWriter` is the thin stateful wrapper
 * that assigns the next cue number.
 *
 * `segment.startMs`/`endMs` are the global wall-clock range, continuous
 * across a sub-session reset — this file only formats them, never
 * recomputes them. Cue numbering (1, 2, 3, ...) is this writer's own
 * concern, independent of any store-assigned `seq`.
 */
import type { TranscriptSegment } from "../ui/transcriptStore";
import type { AppendableFile } from "./fileSink";

/** Everything `srtWriter.ts` needs from a finalized segment. */
export type SrtSegment = Pick<TranscriptSegment, "text" | "startMs" | "endMs">;

function pad(value: number, length: number): string {
  return String(value).padStart(length, "0");
}

/**
 * Formats a global-clock millisecond offset as an SRT timestamp:
 * `HH:MM:SS,mmm` — zero-padded, comma as the decimal separator (SRT's exact
 * required format, not the ISO/`.` variant). Negative input clamps to 0
 * (defensive only; the global clock never produces negative offsets).
 */
export function formatSrtTimestamp(ms: number): string {
  const totalMs = Math.max(0, Math.round(ms));
  const hours = Math.floor(totalMs / 3_600_000);
  const minutes = Math.floor((totalMs % 3_600_000) / 60_000);
  const seconds = Math.floor((totalMs % 60_000) / 1000);
  const millis = totalMs % 1000;
  return `${pad(hours, 2)}:${pad(minutes, 2)}:${pad(seconds, 2)},${pad(millis, 3)}`;
}

/**
 * Collapses any run of CR/LF in `text` to a single space. Cue text is
 * written unescaped into the `.srt`, so an embedded `\n\n` would read as
 * SRT's own cue-terminating blank line and silently truncate the cue — and
 * everything numbered after it — early.
 */
function collapseNewlines(text: string): string {
  return text.replace(/[\r\n]+/g, " ");
}

/**
 * Formats one complete SRT cue block: cue number, `start --> end` timestamp
 * line, the segment's text, then the blank line that separates cues (SRT's
 * required trailing blank line — each cue's own, so simply concatenating
 * consecutive cues in order already yields a valid `.srt`).
 */
export function formatSrtCue(cueNumber: number, segment: SrtSegment): string {
  const timing = `${formatSrtTimestamp(segment.startMs)} --> ${formatSrtTimestamp(segment.endMs)}`;
  return `${cueNumber}\n${timing}\n${collapseNewlines(segment.text.trim())}\n\n`;
}

/**
 * True for a segment with visible text — the shared whitespace-only-skip
 * rule `formatSrt` and `formatSrtWithSpeakers` both filter by, so a
 * null-speaker whitespace-only segment can't slip past one and not the
 * other and break SD-3's byte-identical equality.
 */
export function hasCueText(segment: Pick<SrtSegment, "text">): boolean {
  return segment.text.trim().length > 0;
}

/**
 * Pure reference formatting: the whole `.srt` file's content if every
 * segment were written at once, in order, numbered 1..N. `SrtWriter`'s
 * incremental `writeSegment()` calls must reproduce this exact string when
 * concatenated. A whitespace-only segment is skipped — the same rule
 * `formatTranscriptText`/`TxtWriter` apply — so cue numbers stay contiguous
 * across the skip.
 */
export function formatSrt(segments: readonly SrtSegment[]): string {
  return segments
    .filter(hasCueText)
    .map((segment, index) => formatSrtCue(index + 1, segment))
    .join("");
}

const encoder = new TextEncoder();

/**
 * Thin I/O wrapper over one `.srt` `AppendableFile`: opens once at session
 * start (by the caller), then `writeSegment()` once per finalized segment,
 * in arrival order (cue numbers are assigned in call order, not derived
 * from the segment's own timestamps).
 */
export class SrtWriter {
  readonly #file: AppendableFile;
  #nextCueNumber = 1;

  constructor(file: AppendableFile) {
    this.#file = file;
  }

  /** Appends the next numbered cue for one finalized segment. No-op for an only-whitespace segment — matches `TxtWriter.writeSegment`'s own skip, and keeps cue numbers contiguous. */
  async writeSegment(segment: SrtSegment): Promise<void> {
    if (segment.text.trim().length === 0) return;
    const cue = formatSrtCue(this.#nextCueNumber, segment);
    this.#nextCueNumber += 1;
    await this.#file.append(encoder.encode(cue));
  }

  /** Releases the underlying file. Safe to call once the session is done. */
  async close(): Promise<void> {
    await this.#file.close();
  }
}
