/** One ranged run; the token is held HERE per run: the worker holds one accumulation, so an overlapping run would silently mix speaker counts, and a token on the shared handle would be overwritten. */

import type { FinishDiarizationOptions } from "../diarization/diarize";
import type { Diarizer } from "../engine/engine";
import type { RangeDiarizationConsumer } from "./postHocRun";

export interface RangeDiarizationConsumerOptions {
  finishOptions: FinishDiarizationOptions;
  /** Meeting path omits it: `runDiarization` already loaded the models and `engine.load()` is not idempotent (it rebuilds the ORT session). The import path supplies it: its speaker pass rides along and nothing else loads them. */
  prepare?: () => Promise<void>;
  /** R20: the speaker step can run for half an hour, so it must show something that moves. */
  onRangeDone?: (done: number) => void;
}

/** One instance per pass: never reuse one across two passes. */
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
