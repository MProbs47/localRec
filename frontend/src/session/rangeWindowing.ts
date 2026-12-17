/**
 * The window/overlap/dedup Seam handling, shared by the two drivers that
 * need it (`liveBlockDriver.ts`, the reference implementation, and the
 * ranged post-hoc path). Both transcribe overlapping buffers — Whisper has
 * no cross-window attention, so a word at a buffer's cut-off can be
 * truncated without trailing context — and dedup by TIMESTAMP, not text:
 * a monotonic `committedUntilMs` boundary is advanced past every segment
 * whose MIDPOINT already fell before it.
 *
 * That midpoint dedup is one-sided: it can skip a later duplicate, but
 * can't take back a segment already emitted whose OWN buffer cut it off
 * mid-sentence before a later buffer got to re-hear it whole. That is the
 * gap `commitSegments`'s optional defer window closes, by never emitting a
 * potentially-truncated-and-recoverable segment until it's known whether
 * the next buffer heard it whole. Only the ranged post-hoc path opts into
 * this — the live driver always has a fresh window coming.
 *
 * Everything below is pure — no state, no timers, no I/O.
 */
import type { TranscriptSegment } from "../worker/model/transcriptionEngine";
import type { FinalSegment } from "./recordingCoordinator";

/**
 * Adds `windowStartMs` to every segment's `startMs`/`endMs`, turning
 * Whisper's window-LOCAL timestamps (0-based within the transcribed buffer)
 * into GLOBAL (whole-recording) timestamps. Pure — no side effects, no
 * dependency on driver state.
 */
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

/** Optional defer window for `commitSegments` — see that function's doc comment. */
export interface CommitSegmentsOptions {
  /**
   * The end of the transcribed buffer, on the global (whole-recording) clock —
   * where the engine had to stop regardless of whether a sentence had. A
   * segment whose `endMs` reaches this far (`>=`, not `>`: the ordinary case
   * IS a segment landing exactly on the buffer's own end, since Whisper
   * cannot report a timestamp past audio it was never given) is potentially
   * truncated, not necessarily complete.
   */
  cutMs: number;
  /**
   * The global start of the audio the NEXT buffer will re-hear as lead-in. A
   * segment starting at or after this point is recoverable — worth
   * withholding, because the next call gets a real chance to transcribe it
   * whole. A segment starting earlier only partially overlaps the next
   * buffer's lead-in, so withholding it would risk losing the part outside
   * that overlap for good; that one is emitted now, truncated or not.
   */
  leadInStartMs: number;
}

/**
 * The overlap-dedup core (see this file's header for the full rationale).
 * Given a buffer's segments already converted to GLOBAL timestamps, keeps only
 * the segments that represent genuinely NEW content — i.e. whose MIDPOINT
 * (`(startMs + endMs) / 2`) falls at or after `committedUntilMs`. A segment
 * whose midpoint is still before that boundary is content already committed
 * from an earlier buffer's tail.
 *
 * After collecting the kept segments (in their original order), advances
 * `committedUntilMs` to the maximum `endMs` among them — the new boundary for
 * the NEXT call. If nothing was kept, `committedUntilMs` is returned unchanged;
 * there is nothing new to advance past.
 *
 * `options`, when given, adds a DEFER step ahead of the ordinary keep/drop
 * decision (see this file's header for why the midpoint dedup alone can't
 * handle this): a segment that is both potentially truncated
 * (`segment.endMs >= options.cutMs`) AND recoverable
 * (`segment.startMs >= options.leadInStartMs`) is neither emitted nor allowed
 * to advance `committedUntilMs` — it comes back in `deferred` instead, for the
 * caller to resolve once it knows whether the next buffer heard the sentence
 * whole. Without `options` (the live driver's call), `deferred` is always
 * empty.
 *
 * Pure — no side effects; the caller decides what to do with `blocks` (emit
 * them), `committedUntilMs` (store it for the next call) and `deferred`
 * (hold onto it and resolve it against the next call's outcome).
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
    if (midpointMs < committedUntilMs) continue; // already-committed overlap region — a duplicate of earlier output

    if (options && segment.endMs >= options.cutMs && segment.startMs >= options.leadInStartMs) {
      // Potentially truncated AND recoverable — withhold rather than risk a
      // duplicate the one-sided dedup could never undo (see file header).
      deferred.push({ text: segment.text, startMs: segment.startMs, endMs: segment.endMs });
      continue;
    }

    blocks.push({ text: segment.text, startMs: segment.startMs, endMs: segment.endMs });
    if (segment.endMs > maxEndMs) maxEndMs = segment.endMs;
  }

  return { blocks, committedUntilMs: blocks.length > 0 ? maxEndMs : committedUntilMs, deferred };
}

/**
 * The trailing `overlapMs` of a range's PCM — the lead-in the NEXT range is
 * transcribed with, so a sentence cut in half by a range boundary is heard
 * whole at least once. Returns an empty array when there is nothing to keep.
 *
 * This deliberately does NOT move the range grid: the ranges themselves stay
 * whole multiples of the segmentation window (KTD5) because speaker
 * segmentation windows internally at exactly that size. The overlap is a
 * transcription-only lead-in, prepended to the buffer handed to Whisper and
 * nowhere else.
 */
export function overlapTail(
  pcm: Float32Array,
  overlapMs: number,
  sampleRate: number,
): Float32Array {
  if (!(overlapMs > 0) || pcm.length === 0) return new Float32Array(0);
  const samples = Math.min(pcm.length, Math.floor((overlapMs / 1000) * sampleRate));
  if (samples <= 0) return new Float32Array(0);
  // `slice`, not `subarray`: a view would pin the whole range's buffer alive
  // for the lifetime of the next range, which is precisely the retention this
  // plan exists to remove.
  return pcm.slice(pcm.length - samples);
}

/** Joins the previous range's overlap tail to a range's own PCM. Returns `pcm` untouched when there is no tail. */
export function withLeadIn(tail: Float32Array, pcm: Float32Array): Float32Array {
  if (tail.length === 0) return pcm;
  const joined = new Float32Array(tail.length + pcm.length);
  joined.set(tail, 0);
  joined.set(pcm, tail.length);
  return joined;
}
