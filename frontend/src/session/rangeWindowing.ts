/** Pure window/overlap/dedup for both drivers; dedup is by TIMESTAMP, never text (ADR-0009). */
import type { TranscriptSegment } from "../worker/model/transcriptionEngine";
import type { FinalSegment } from "./recordingCoordinator";

export function offsetSegments(
  local: TranscriptSegment[],
  windowStartMs: number,
): TranscriptSegment[] {
  return local.map((segment) => ({
    text: segment.text,
    startMs: segment.startMs + windowStartMs,
    endMs: segment.endMs + windowStartMs,
  }));
}

export interface CommitSegmentsOptions {
  /** Buffer end on the global clock; `>=` not `>`: Whisper never reports a timestamp past the audio it got. */
  cutMs: number;
  /** Global start of the next buffer's lead-in: an earlier-starting segment is emitted now, truncated or not. */
  leadInStartMs: number;
}

/**
 * With `options`, a segment truncated (`endMs >= cutMs`) AND recoverable (`startMs >= leadInStartMs`)
 * is returned in `deferred` and does not advance the boundary; without them `deferred` is empty.
 */
export function commitSegments(
  globalSegments: TranscriptSegment[],
  committedUntilMs: number,
  options?: CommitSegmentsOptions,
): { blocks: FinalSegment[]; committedUntilMs: number; deferred: FinalSegment[] } {
  const blocks: FinalSegment[] = [];
  const deferred: FinalSegment[] = [];
  let maxEndMs = committedUntilMs;

  for (const segment of globalSegments) {
    const midpointMs = (segment.startMs + segment.endMs) / 2;
    if (midpointMs < committedUntilMs) continue;

    if (options && segment.endMs >= options.cutMs && segment.startMs >= options.leadInStartMs) {
      deferred.push({ text: segment.text, startMs: segment.startMs, endMs: segment.endMs });
      continue;
    }

    blocks.push({ text: segment.text, startMs: segment.startMs, endMs: segment.endMs });
    if (segment.endMs > maxEndMs) maxEndMs = segment.endMs;
  }

  return { blocks, committedUntilMs: blocks.length > 0 ? maxEndMs : committedUntilMs, deferred };
}

/** Lead-in for the next range; does NOT move the range grid, which stays whole multiples of the segmentation window (KTD5). */
export function overlapTail(
  pcm: Float32Array,
  overlapMs: number,
  sampleRate: number,
): Float32Array {
  if (!(overlapMs > 0) || pcm.length === 0) return new Float32Array(0);
  const samples = Math.min(pcm.length, Math.floor((overlapMs / 1000) * sampleRate));
  if (samples <= 0) return new Float32Array(0);
  // `slice`, not `subarray`: a view would pin the whole range's buffer alive.
  return pcm.slice(pcm.length - samples);
}

export function withLeadIn(tail: Float32Array, pcm: Float32Array): Float32Array {
  if (tail.length === 0) return pcm;
  const joined = new Float32Array(tail.length + pcm.length);
  joined.set(tail, 0);
  joined.set(pcm, tail.length);
  return joined;
}
