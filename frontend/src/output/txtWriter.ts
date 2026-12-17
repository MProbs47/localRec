/** Joining rule: one space between trimmed segments, never a newline or index. */

import type { AppendableFile } from "./fileSink";
import type { TranscriptSegment } from "./transcriptStore";

export type TxtSegment = Pick<TranscriptSegment, "text">;

/** `TxtWriter`'s appends must concatenate to exactly this string. */
export function formatTranscriptText(segments: readonly TxtSegment[]): string {
  return segments
    .map((segment) => segment.text.trim())
    .filter((text) => text.length > 0)
    .join(" ");
}

/** Empty string means append nothing (only-whitespace segment). */
export function formatTxtAppend(segment: TxtSegment, hasWrittenAny: boolean): string {
  const trimmed = segment.text.trim();
  if (trimmed.length === 0) return "";
  return hasWrittenAny ? ` ${trimmed}` : trimmed;
}

const encoder = new TextEncoder();

export class TxtWriter {
  readonly #file: AppendableFile;
  #hasWrittenAny = false;

  constructor(file: AppendableFile) {
    this.#file = file;
  }

  async writeSegment(segment: TxtSegment): Promise<void> {
    const chunk = formatTxtAppend(segment, this.#hasWrittenAny);
    if (chunk.length === 0) return;
    this.#hasWrittenAny = true;
    await this.#file.append(encoder.encode(chunk));
  }

  async close(): Promise<void> {
    await this.#file.close();
  }
}
