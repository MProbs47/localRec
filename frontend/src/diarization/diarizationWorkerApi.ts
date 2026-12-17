/** The diarization worker's contract, kept apart from the entry file so callers need not import the entry. */
import type { FinishDiarizationOptions, RangedDiarizerOptions } from "./diarize";
import type { DiarizationRunToken } from "./runToken";
import type { SpeakerTimeline } from "./types";

export interface DiarizationWorkerApi {
  /** Loads both diarization models (reports combined 0..1 progress). Idempotent-ish: safe to call once before the first range. */
  initialize(onProgress: (fraction: number) => void): Promise<void>;
  /** Starts a ranged run, discarding whatever a previous run left behind, and returns that run's token. */
  beginRangedDiarization(options?: RangedDiarizerOptions): Promise<DiarizationRunToken>;
  /** Segments and embeds one range of the run `token` names, offsetting its segments by `rangeStartMs` onto the recording's clock. */
  segmentAndEmbedRange(
    token: DiarizationRunToken,
    pcm: Float32Array,
    rangeStartMs: number,
  ): Promise<void>;
  /** Clusters every range accumulated for the run `token` names and returns the speaker timeline (KTD6). */
  finishDiarization(
    token: DiarizationRunToken,
    options: FinishDiarizationOptions,
  ): Promise<SpeakerTimeline>;
}
