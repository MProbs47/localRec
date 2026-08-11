/**
 * Binds `Engine`'s diarization handle to ONE ranged run, so `postHocRun` can
 * drive it as the plain `begin` / `segmentAndEmbedRange` / `finish` trio it
 * expects.
 *
 * **What this is really for: the run token.** The worker outlives a run and
 * holds exactly one accumulation. Two runs that overlap — the meeting path's
 * on-demand second pass started while an import's ride-along pass is between
 * ranges, which nothing prevents once the first pass is momentarily idle —
 * would otherwise share the second one's accumulator, and both would report
 * speaker counts derived from a mixture of two recordings. Nothing throws and
 * nothing looks wrong; the only symptom is a wrong answer. The worker refuses a
 * call whose token it has moved past, and the token is held HERE, per run,
 * because `Engine`'s handle is a single long-lived object shared by both paths
 * — a token stored there would be overwritten by the newer run and would then
 * sign the older run's calls with it, which is the very confusion it exists to
 * stop.
 *
 * It also removes the second reason this existed twice: `App.tsx` built the
 * object inline in both the import path and the meeting path, with the progress
 * bookkeeping in one of them and the model load in the other.
 */
import type { Diarizer } from '../engine/engine';
import type { FinishDiarizationOptions } from '../diarization/diarize';
import type { RangeDiarizationConsumer } from './postHocRun';

export interface RangeDiarizationConsumerOptions {
  /** The clustering decisions, resolved once by the caller so both paths make them identically. */
  finishOptions: FinishDiarizationOptions;
  /**
   * Run before the first range, for a caller that has not loaded the models
   * yet. The meeting path omits it because `runDiarization` has already loaded
   * them and `engine.load()` is not idempotent — it rebuilds the ORT session,
   * which is the expensive half. The import path supplies it, because its
   * speaker pass rides along on the transcription's pass and nothing else on
   * that route asks.
   */
  prepare?: () => Promise<void>;
  /**
   * Reports how many ranges have been embedded so far. R20: the speaker step
   * can run for half an hour, so it has to show something that moves.
   */
  onRangeDone?: (done: number) => void;
}

/** Builds the per-run consumer. One instance per pass — never reuse one across two passes. */
export function createRangeDiarizationConsumer(
  diarizer: Diarizer,
  options: RangeDiarizationConsumerOptions,
): RangeDiarizationConsumer {
  let token: string | null = null;
  let done = 0;

  /** The run has to have been begun. Calling out of order is a programming error, not a runtime condition. */
  const activeToken = (call: string): string => {
    if (token === null) throw new Error(`${call} was called before beginRangedDiarization`);
    return token;
  };

  return {
    async begin() {
      await options.prepare?.();
      done = 0;
      token = await diarizer.beginRangedDiarization();
    },
    async segmentAndEmbedRange(pcm, rangeStartMs) {
      await diarizer.segmentAndEmbedRange(activeToken('segmentAndEmbedRange'), pcm, rangeStartMs);
      done += 1;
      options.onRangeDone?.(done);
    },
    finish() {
      return diarizer.finishDiarization(activeToken('finish'), options.finishOptions);
    },
  };
}
