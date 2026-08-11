/**
 * The window/overlap/dedup seam handling, shared by the two drivers that need
 * it (plan 011, KTD7). It was written for the live path
 * (`liveBlockDriver.ts`) and is the reference implementation, not a sketch —
 * so the ranged post-hoc path consumes it rather than growing a second one
 * that would drift.
 *
 * **Both drivers have the same problem.** Whisper has no cross-window
 * attention: it transcribes whatever buffer it is handed, once. A word spoken
 * right at a buffer's cut-off may be truncated or mis-heard for lack of
 * trailing context, so each buffer OVERLAPS the previous one — and naively
 * emitting every segment from every buffer would then emit the overlap's
 * content twice.
 *
 * **The dedup is by TIMESTAMP, not by text.** Whisper's timestamps are real
 * audio-relative positions, so a segment re-transcribed in two consecutive
 * buffers lands at ~the same GLOBAL time in both. Tracking a monotonic
 * `committedUntilMs` boundary and emitting only segments whose MIDPOINT falls
 * at or after it means the overlap region is emitted from whichever buffer
 * transcribes it first, and silently skipped when the next one re-transcribes
 * the identical timespan — no string comparison, no brittle "does this text
 * roughly match" heuristic that Whisper re-wording or re-punctuating the same
 * audio would defeat.
 *
 * **The midpoint dedup is one-sided, and that is exactly the gap `commitSegments`'s
 * optional defer window closes (plan 011 Block C).** It can only skip a LATER
 * segment whose midpoint has already fallen behind `committedUntilMs` — it has
 * no way to take back a segment already emitted by an EARLIER call. A buffer
 * transcribed right up to its own end can report a segment truncated by that
 * cut-off (Whisper had to stop there whether or not the sentence had), and
 * once that truncated segment is emitted, `committedUntilMs` moves past it —
 * so when the next buffer re-transcribes the same stretch with enough lead-in
 * to hear it whole, the midpoint check lets the complete version through too,
 * as new content. The fix is not a smarter dedup on the way out; it is to
 * never emit the potentially-truncated segment in the first place, until it
 * is known whether the next buffer will hear it whole. The ranged post-hoc
 * path (`importPipeline.ts`) is the only caller that opts into this — the
 * live driver never runs long enough past its last window for a withheld
 * segment to matter, and always has a fresh window coming to re-hear it.
 *
 * The two drivers differ only in where the buffers come from: a rolling live
 * mic buffer, or consecutive ranges off a `PcmRangeSource`. Everything below
 * is pure — no state, no timers, no I/O.
 */
import type { TranscriptSegment } from '../worker/model/transcriptionEngine';
import type { FinalSegment } from './recordingCoordinator';

/**
 * Adds `windowStartMs` to every segment's `startMs`/`endMs`, turning
 * Whisper's window-LOCAL timestamps (0-based within the transcribed buffer)
 * into GLOBAL (whole-recording) timestamps. Pure — no side effects, no
 * dependency on driver state.
 */
export function offsetSegments(local: TranscriptSegment[], windowStartMs: number): TranscriptSegment[] {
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
 * decision (plan 011 Block C — see this file's header for why the midpoint
 * dedup alone cannot handle this): a segment that is both potentially
 * truncated (`segment.endMs >= options.cutMs`) AND recoverable
 * (`segment.startMs >= options.leadInStartMs`) is neither emitted nor allowed
 * to advance `committedUntilMs` — it comes back in `deferred` instead, for the
 * caller to resolve once it knows whether the next buffer heard the sentence
 * whole. Without `options` (the live driver's call, unchanged), `deferred` is
 * always empty and every other value is byte-for-byte what this function
 * returned before Block C.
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
export function overlapTail(pcm: Float32Array, overlapMs: number, sampleRate: number): Float32Array {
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
