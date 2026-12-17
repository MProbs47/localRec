/**
 * One ranged run. The token is held HERE per run: the worker holds one accumulation, so an
 * overlapping run would silently mix speaker counts, and a token on the shared handle would be overwritten.
 */

import type { FinishDiarizationOptions } from "../diarization/diarize";
import type { Diarizer } from "../engine/engine";
import type { RangeDiarizationConsumer } from "./postHocRun";

export interface RangeDiarizationConsumerOptions {
  finishOptions: FinishDiarizationOptions;
  /** Meeting path omits it: `engine.load()` is not idempotent (it rebuilds the ORT session). */
  prepare?: () => Promise<void>;
  /** R20: the speaker step can run for half an hour, so it must show something that moves. */
  onRangeDone?: (done: number) => void;
}

export function createRangeDiarizationConsumer(
  diarizer: Diarizer,
  options: RangeDiarizationConsumerOptions,
): RangeDiarizationConsumer {
  let token: string | null = null;
  let done = 0;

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
      await diarizer.segmentAndEmbedRange(activeToken("segmentAndEmbedRange"), pcm, rangeStartMs);
      done += 1;
      options.onRangeDone?.(done);
    },
    finish() {
      return diarizer.finishDiarization(activeToken("finish"), options.finishOptions);
    },
  };
}
