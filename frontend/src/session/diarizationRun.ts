/**
 * Shared by an import's ride-along speaker pass and a meeting's second pass.
 * SD-3: any failure resolves to `diarized: false` with every speaker `null`, never a throw.
 */
import { type AlignedSegment, alignTranscript, type TimedTextSegment } from "../diarization/align";
import type { ClusterOptions } from "../diarization/clustering";
import type { FinishDiarizationOptions } from "../diarization/diarize";
import { DEFAULT_CLUSTER_THRESHOLD } from "../diarization/diarize";
import type { SpeakerTimeline } from "../diarization/types";

/* `min_cluster_size` is deliberately NOT set: see ADR-0006. */

export interface DiarizationRunDeps {
  /** Downloads/loads the diarization models, reporting 0..1. */
  initialize: (onProgress: (fraction: number) => void) => Promise<void>;
  /** Taking a thunk, not audio, lets an import reuse its transcription pass (R2) while a meeting runs a second (R17). */
  runPass: (options: FinishDiarizationOptions) => Promise<SpeakerTimeline>;
}

export interface DiarizationRunInput {
  segments: readonly TimedTextSegment[];
  clustering?: ClusterOptions;
  knownSpeakerCount?: number;
}

export interface DiarizationRunResult {
  aligned: AlignedSegment[];
  timeline: SpeakerTimeline;
  diarized: boolean;
  error?: unknown;
}

/** SD-3 fallback; exported because the import path builds its own result and must fail the same way. */
export function diarizationFallback(
  segments: readonly TimedTextSegment[],
  error?: unknown,
): DiarizationRunResult {
  return { aligned: alignTranscript(segments, []), timeline: [], diarized: false, error };
}

export function diarizationResult(
  segments: readonly TimedTextSegment[],
  timeline: SpeakerTimeline,
): DiarizationRunResult {
  return { aligned: alignTranscript(segments, timeline), timeline, diarized: true };
}

/** Resolved once: both entry points must not disagree about the threshold or the share floor. */
export function resolveFinishOptions(
  input: Pick<DiarizationRunInput, "clustering" | "knownSpeakerCount">,
): FinishDiarizationOptions {
  return {
    clustering: input.clustering ?? { mode: "auto", distanceThreshold: DEFAULT_CLUSTER_THRESHOLD },
    knownSpeakerCount: input.knownSpeakerCount,
  };
}

export async function runDiarization(
  input: DiarizationRunInput,
  deps: DiarizationRunDeps,
  onProgress: (fraction: number) => void = () => {},
): Promise<DiarizationRunResult> {
  try {
    await deps.initialize(onProgress);
    const timeline = await deps.runPass(resolveFinishOptions(input));
    return diarizationResult(input.segments, timeline);
  } catch (error) {
    return diarizationFallback(input.segments, error);
  }
}
