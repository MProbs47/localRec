/** `startMs`/`endMs` are the global clock, only formatted here. Cue numbers are this writer's own, not the store's `seq`. */

import type { AppendableFile } from "./fileSink";
import type { TranscriptSegment } from "./transcriptStore";

export type SrtSegment = Pick<TranscriptSegment, "text" | "startMs" | "endMs">;

function pad(value: number, length: number): string {
  return String(value).padStart(length, "0");
}

/** `HH:MM:SS,mmm`: SRT requires the comma, not the ISO `.`. */
export function formatSrtTimestamp(ms: number): string {
  const totalMs = Math.max(0, Math.round(ms));
  const hours = Math.floor(totalMs / 3_600_000);
  const minutes = Math.floor((totalMs % 3_600_000) / 60_000);
  const seconds = Math.floor((totalMs % 60_000) / 1000);
  const millis = totalMs % 1000;
  return `${pad(hours, 2)}:${pad(minutes, 2)}:${pad(seconds, 2)},${pad(millis, 3)}`;
}

/** Cue text is written unescaped: an embedded `\n\n` would end the cue early and truncate everything after it. */
function collapseNewlines(text: string): string {
  return text.replace(/[\r\n]+/g, " ");
}

export function formatSrtCue(cueNumber: number, segment: SrtSegment): string {
  const timing = `${formatSrtTimestamp(segment.startMs)} --> ${formatSrtTimestamp(segment.endMs)}`;
  return `${cueNumber}\n${timing}\n${collapseNewlines(segment.text.trim())}\n\n`;
}

/** Shared skip rule of `formatSrt` and `formatSrtWithSpeakers`; keeps SD-3's byte-identical equality. */
export function hasCueText(segment: Pick<SrtSegment, "text">): boolean {
  return segment.text.trim().length > 0;
}

/** `SrtWriter`'s appends must concatenate to exactly this string; cue numbers stay contiguous across skipped segments. */
export function formatSrt(segments: readonly SrtSegment[]): string {
  return segments
    .filter(hasCueText)
    .map((segment, index) => formatSrtCue(index + 1, segment))
    .join("");
}

const encoder = new TextEncoder();

export class SrtWriter {
  readonly #file: AppendableFile;
  #nextCueNumber = 1;

  constructor(file: AppendableFile) {
    this.#file = file;
  }

  async writeSegment(segment: SrtSegment): Promise<void> {
    if (segment.text.trim().length === 0) return;
    const cue = formatSrtCue(this.#nextCueNumber, segment);
    this.#nextCueNumber += 1;
    await this.#file.append(encoder.encode(cue));
  }

  async close(): Promise<void> {
    await this.#file.close();
  }
}
