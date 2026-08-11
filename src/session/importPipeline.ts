/**
 * The transcription half of a post-hoc run: **one range in, its new segments
 * routed out**. It does not open a file, does not own a loop and does not open
 * or close the recording lifecycle — `postHocRun.ts` drives it once per range
 * and owns all three (plan 011, KTD13).
 *
 * **Why this stopped being a whole-file call.** It used to decode the picked
 * `Blob` in one go and hand Whisper the entire recording. A 4 h recording is
 * several GB of 16 kHz mono that way, and Chromium reports that allocation
 * failure as an undecodable-file error. Now the file arrives as consecutive
 * 16 kHz mono ranges off a `PcmRangeSource`, and this module transcribes one at
 * a time. Whisper's own cost is unchanged — transformers.js already chunked the
 * long buffer internally — but nothing is ever resident whole.
 *
 * **Seam handling is `rangeWindowing.ts`'s, not a second copy** (KTD7). Each
 * range is transcribed with the previous range's trailing `overlapMs` prepended
 * as lead-in, so a sentence cut in half by a range boundary is heard whole at
 * least once; the timestamp dedup then emits it exactly once, at its true
 * global position. The overlap is a transcription-only lead-in — the range grid
 * itself stays a whole multiple of the segmentation window (KTD5), because
 * speaker segmentation windows internally at exactly that size and a boundary
 * off that grid degrades it.
 *
 * **Why reuse `RecordingCoordinator` instead of a parallel import-specific
 * writer path.** An imported file's transcript needs exactly the same outputs a
 * live recording's does — the `.txt`/`.srt` export files (KTD16's "geteilte
 * Post-hoc-Pipeline" applies to output, not just input) and the `SessionStore`
 * mirror, so an interrupted import is a crash-recoverable session too, for
 * free. `postHocRun` opens and closes that lifecycle once around the whole run;
 * this module only writes into it.
 *
 * **Abort.** `signal` is handed straight through to `transcribeFile`. A single
 * long-form `transcribe()` call is atomic — transformers.js 4.2.0 has no
 * mid-call cancellation hook — so a signal can only be honoured BEFORE a call
 * starts. Ranging makes that meaningfully better than it was: the check now
 * happens once per range rather than once per recording.
 *
 * `TranscriptSegment` (`transcriptionEngine.ts`) and `FinalSegment`
 * (`recordingCoordinator.ts`) are structurally identical — `{ text, startMs,
 * endMs }` — so segments pass straight through this module with no mapping.
 */
import { DEFAULT_OVERLAP_MS, DEFAULT_SAMPLE_RATE } from './liveBlockDriver';
import { commitSegments, offsetSegments, overlapTail, withLeadIn } from './rangeWindowing';
import type { FinalSegment } from './recordingCoordinator';
import type { PcmRange } from '../audio/pcmRangeSource';
import type { TranscriptSegment } from '../worker/model/transcriptionEngine';

/**
 * C2: how close `range.startMs` must land to `tailEndMs` to count as
 * "contiguous with the previous range". `tailEndMs` is computed here as
 * `range.startMs + (pcm.length / sampleRate) * 1000`, while the NEXT range's
 * own `startMs` comes from an independent `Math.round(startSec * 1000)` in
 * `pcmRangeSource.ts` — the two agree only when a range's decoded PCM is
 * exactly its nominal length. Any real-world range that decodes a fraction
 * short (an encoder gap, a truncated last packet, a resample that rounds
 * down) leaves the two off by a fraction of a millisecond, and exact equality
 * would then silently drop the lead-in with no log and no marker — precisely
 * the truncation the overlap exists to prevent. Exact equality only
 * accidentally expressed the real intent, "picks up seamlessly where the
 * tail left off"; this tolerance expresses it directly. One sample at 16 kHz
 * is 0.0625 ms, so 1 ms is comfortably above any rounding remainder and
 * comfortably below any genuine gap.
 */
const CONTIGUOUS_TOLERANCE_MS = 1;

/**
 * Which step of a post-hoc run is currently running — drives `App.tsx`'s
 * progress screen copy. `'decoding'` now covers opening the file and
 * establishing its duration (on the app's own `.webm` that is a full-file
 * cluster walk, because MediaRecorder writes no Cues), `'transcribing'` covers
 * the ranges.
 */
export type ImportPhase = 'decoding' | 'transcribing';

/**
 * The narrow slice of `RecordingCoordinator` a post-hoc run drives —
 * deliberately not the concrete class, so a test fake needs neither a real
 * `SessionStore` nor a real `FileSink`. A real `RecordingCoordinator` instance
 * satisfies this structurally. `startRecorder`'s signature is narrowed to
 * exactly what is ever passed (`() => null` — a post-hoc run has no live
 * microphone, so no `.webm` audio writer opens for it).
 */
export interface ImportPipelineCoordinator {
  start(startRecorder: () => null): Promise<void>;
  stop(): Promise<void>;
  handleFinal(segment: FinalSegment): Promise<void>;
}

export interface RangeTranscriberDeps {
  /**
   * Long-form batch transcription of ONE range — production: a thin wrapper
   * over the worker's `transcribeFile(pcm)`, returning segments with timestamps
   * local to the buffer it was handed.
   */
  transcribeFile: (
    pcm: Float32Array,
    opts?: { onProgress?: (fraction: number) => void; signal?: AbortSignal },
  ) => Promise<TranscriptSegment[]>;
  /** Where finished segments are written — production: `App.tsx`'s coordinator instance. */
  coordinator: Pick<ImportPipelineCoordinator, 'handleFinal'>;
  /**
   * Mirrors each finished segment into the on-screen transcript store —
   * production: `transcriptStoreRef.current.append`. Optional: a headless
   * caller may have no display.
   */
  onSegment?: (segment: FinalSegment) => void;
  /** Transcription-only lead-in carried across range seams; defaults to the live driver's `DEFAULT_OVERLAP_MS`. */
  overlapMs?: number;
  /** 16 kHz mono everywhere; only a test needs otherwise. */
  sampleRate?: number;
  /** Forwarded to `transcribeFile` — honoured before each range starts (see file header). */
  signal?: AbortSignal;
}

export interface RangeTranscriber {
  /**
   * Transcribes one range and routes its genuinely new segments to
   * `onSegment` and `coordinator.handleFinal`, in time order. `onProgress`
   * reports 0..1 WITHIN this range; the caller turns that into whole-run
   * progress. An empty range is a no-op.
   */
  transcribeRange(range: PcmRange, onProgress?: (fraction: number) => void): Promise<void>;
  /**
   * C1(c): emits and clears whatever `pending` is still holding — the LAST
   * range's segment that reached its buffer's own end, withheld in case a
   * next range would hear it whole. There is no next range once the caller
   * has finished the loop, so the caller MUST call this once after the last
   * `transcribeRange`, or that final segment is lost rather than merely
   * truncated. A no-op when nothing is pending.
   */
  flush(): Promise<void>;
}

/**
 * Builds the per-range transcription step. The returned object carries the two
 * pieces of state a seam needs — the previous range's overlap tail and the
 * monotonic committed boundary — and nothing else.
 */
export function createRangeTranscriber(deps: RangeTranscriberDeps): RangeTranscriber {
  const overlapMs = deps.overlapMs ?? DEFAULT_OVERLAP_MS;
  const sampleRate = deps.sampleRate ?? DEFAULT_SAMPLE_RATE;

  /** The previous range's trailing audio, prepended to the next range's buffer. */
  let tail: Float32Array = new Float32Array(0);
  /** Global ms up to which content has already been emitted — the dedup boundary. */
  let committedUntilMs = 0;
  /** Where `tail` ends on the recording's clock, so a non-contiguous range can discard it. */
  let tailEndMs = 0;
  /**
   * C1(b): the previous range's segment(s) withheld by `commitSegments`'s
   * defer window — reached that range's buffer end, so potentially
   * truncated, but started within the tail this transcriber kept, so
   * potentially recoverable. Resolved one range later, once it is known
   * whether THIS range's lead-in let the engine hear it whole.
   */
  let pending: FinalSegment[] = [];

  /** Routes one finished segment to `onSegment` and `coordinator.handleFinal` — shared by the per-range path and `flush()`/pending resolution below. */
  const emit = async (segment: FinalSegment): Promise<void> => {
    deps.onSegment?.(segment);
    // Awaited: serializes the writes and lets `stop()`'s drain pick up
    // every segment before the writers close. Not rethrown, though: a
    // rejection here is a refused write (e.g. IndexedDB quota), already
    // reported through `onPersistenceFailure` inside `handleFinal` itself
    // — the caller's job is only to keep the writes in order, not to
    // decide a single refused write ends an otherwise-fine run. The live
    // path makes the same call at the same rejection (`App.tsx`'s
    // `coordinatorRef.current?.handleFinal(segment).catch(() => {})`).
    await deps.coordinator.handleFinal(segment).catch(() => {});
  };

  /**
   * C1(b)/(c): emits whatever is in `pending` and clears it. Called whenever
   * nobody is left to re-hear that audio — a non-contiguous or empty next
   * range, or the run's very end (`flush()`) — because at that point the
   * truncated version is strictly better than losing the sentence outright.
   * `committedUntilMs` is advanced to cover it too, same as an ordinary
   * commit, so a stray later segment over the same span still dedups against
   * it.
   */
  const emitPending = async (): Promise<void> => {
    for (const segment of pending) {
      await emit(segment);
      if (segment.endMs > committedUntilMs) committedUntilMs = segment.endMs;
    }
    pending = [];
  };

  return {
    async transcribeRange(range: PcmRange, onProgress?: (fraction: number) => void): Promise<void> {
      if (range.pcm.length === 0) {
        // A stretch that decoded to nothing. Its neighbours are no longer
        // adjacent, so the lead-in would splice unrelated audio together —
        // and for the same reason, nobody will ever re-hear the audio a
        // withheld segment from before the gap was waiting on.
        await emitPending();
        tail = new Float32Array(0);
        onProgress?.(1);
        return;
      }

      const leadIn: Float32Array =
        Math.abs(range.startMs - tailEndMs) < CONTIGUOUS_TOLERANCE_MS ? tail : new Float32Array(0);

      if (leadIn.length > 0) {
        // Contiguous WITH lead-in: the lead-in IS the withheld segment's
        // audio, so this range's own transcription hears it again — whole
        // this time — and emits it itself via the ordinary commit below.
        // Discard the withheld copy rather than emit it twice.
        pending = [];
      } else {
        // Non-contiguous, or contiguous with nothing kept as lead-in: no
        // range is about to re-hear that audio, so the withheld segment is
        // as complete as it will ever get. Emit it now, before this range's
        // own segments, to keep output in time order.
        await emitPending();
      }

      const buffer = withLeadIn(leadIn, range.pcm);
      const bufferStartMs = range.startMs - (leadIn.length / sampleRate) * 1000;

      // Taken BEFORE the engine call, not after: `transcribeFile` transfers the
      // buffer's ownership to the worker, and with no lead-in that buffer IS
      // `range.pcm`. Reading the tail afterwards would read a detached array and
      // hand the next range a silently empty lead-in.
      const nextTail = overlapTail(range.pcm, overlapMs, sampleRate);
      const nextTailEndMs = range.startMs + (range.pcm.length / sampleRate) * 1000;
      // The transcribed buffer's own end, on the global clock: `bufferStartMs`
      // was pulled back by exactly `leadIn`'s duration, and `buffer`'s length
      // grew by exactly that much, so the two cancel and the buffer ends
      // where the range's own audio does — `nextTailEndMs`. That is also the
      // defer window's cut point (C1(a)): a segment reaching this far in THIS
      // transcription is potentially truncated by it.
      const cutMs = nextTailEndMs;
      // Where the tail this range is about to hand the NEXT range actually
      // starts, globally — using `nextTail`'s real length rather than the
      // nominal `overlapMs`, since `overlapTail` clamps to what the range
      // actually has (a range shorter than `overlapMs` yields a shorter
      // tail). A segment starting before this is only partially covered by
      // that lead-in, so withholding it would risk losing the part outside
      // it for good.
      const leadInStartMs = nextTailEndMs - (nextTail.length / sampleRate) * 1000;

      const local = await deps.transcribeFile(buffer, { onProgress, signal: deps.signal });
      const global = offsetSegments(local, bufferStartMs);
      const committed = commitSegments(global, committedUntilMs, { cutMs, leadInStartMs });
      committedUntilMs = committed.committedUntilMs;

      for (const block of committed.blocks) {
        await emit(block);
      }

      pending = committed.deferred;
      tail = nextTail;
      tailEndMs = nextTailEndMs;
    },

    async flush(): Promise<void> {
      await emitPending();
    },
  };
}
