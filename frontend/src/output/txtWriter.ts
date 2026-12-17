/**
 * Turns finalized transcript segments into the `.txt` output — continuous
 * reading text with no visible segment markers or indices, appended
 * incrementally through `fileSink` as each segment finalizes.
 * `formatTranscriptText` is the pure "write everything at once" reference;
 * `formatTxtAppend` is the pure per-call incremental counterpart. `TxtWriter`
 * is the thin stateful wrapper — it owns no formatting decisions itself.
 *
 * Joining rule: segments are speech utterances, not sentences, so a single
 * space between them (never a per-segment newline, never a visible index)
 * keeps the result reading as one continuous paragraph. Each segment's text
 * is trimmed before joining so leading/trailing model whitespace can't
 * introduce doubled spaces.
 */
import type { TranscriptSegment } from "../ui/transcriptStore";
import type { AppendableFile } from "./fileSink";

/** Everything `txtWriter.ts` needs from a finalized segment. */
export type TxtSegment = Pick<TranscriptSegment, "text">;

/**
 * Pure reference formatting: the whole `.txt` file's content if every
 * segment were written at once, in order. `TxtWriter`'s incremental
 * `append()` calls must reproduce this exact string when concatenated.
 * Segments with only-whitespace text are dropped so they can't introduce
 * doubled spaces or leading/trailing padding.
 */
export function formatTranscriptText(segments: readonly TxtSegment[]): string {
  return segments
    .map((segment) => segment.text.trim())
    .filter((text) => text.length > 0)
    .join(" ");
}

/**
 * The exact chunk one more `TxtWriter.writeSegment()` call must append,
 * given `hasWrittenAny` (whether any earlier segment already produced
 * output for this file). Empty string means "append nothing" — an
 * only-whitespace segment. Applying this in order over a segment sequence,
 * starting from `hasWrittenAny = false`, and concatenating the results
 * reproduces `formatTranscriptText(segments)` exactly.
 */
export function formatTxtAppend(segment: TxtSegment, hasWrittenAny: boolean): string {
  const trimmed = segment.text.trim();
  if (trimmed.length === 0) return "";
  return hasWrittenAny ? ` ${trimmed}` : trimmed;
}

const encoder = new TextEncoder();

/**
 * Thin I/O wrapper over one `.txt` `AppendableFile`: opens once at session
 * start (by the caller), then `writeSegment()` once per finalized segment.
 * Holds exactly the one bit of state `formatTxtAppend` needs
 * (`#hasWrittenAny`); all joining logic lives in the pure functions above.
 */
export class TxtWriter {
  readonly #file: AppendableFile;
  #hasWrittenAny = false;

  constructor(file: AppendableFile) {
    this.#file = file;
  }

  /** Appends one finalized segment's contribution to the continuous text. No-op for an only-whitespace segment. */
  async writeSegment(segment: TxtSegment): Promise<void> {
    const chunk = formatTxtAppend(segment, this.#hasWrittenAny);
    if (chunk.length === 0) return;
    this.#hasWrittenAny = true;
    await this.#file.append(encoder.encode(chunk));
  }

  /** Releases the underlying file. Safe to call once the session is done. */
  async close(): Promise<void> {
    await this.#file.close();
  }
}
