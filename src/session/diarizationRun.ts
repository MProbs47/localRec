/**
 * The shared post-hoc annotation wrapper both entry points use: an import's
 * ride-along speaker pass, and a meeting's on-demand second pass. Takes a
 * `runPass` thunk rather than audio so both converge here regardless of
 * where the timeline comes from — initialize models → one ranged pass →
 * align the transcript against the timeline, everything model-shaped
 * injected for unit-testability.
 *
 * SD-3: any failure resolves to `diarized: false` with every segment's
 * speaker `null` (the plain transcript, unchanged), never a throw.
 */
import { alignTranscript, type AlignedSegment, type TimedTextSegment } from "../diarization/align";
import type { ClusterOptions } from "../diarization/clustering";
import type { FinishDiarizationOptions } from "../diarization/diarize";
import type { SpeakerTimeline } from "../diarization/types";

/**
 * Default auto-clustering cosine-distance threshold — hardware-calibrated.
 * pyannote-3.1's frozen value (0.7045) does not transfer: it assumes
 * centroid linkage, `clustering.ts` runs average linkage, and the distance
 * scale of this JS feature chain differs. On a real 2-speaker interview the
 * measured threshold sweep separated voices at every cut in [0.35, 0.55]
 * and collapsed them from 0.65 up; 0.5 keeps margin on both sides of that
 * cliff. One recording's calibration — the `[diarize]` sweep log exists so
 * the next run can re-judge it.
 */
export const DEFAULT_CLUSTER_THRESHOLD = 0.5;

/**
 * `min_cluster_size` is deliberately NOT set (pyannote-3.1's value of 12
 * made a real 2-speaker interview come out as ONE speaker): pyannote applies
 * the absorb to its whole, dense segmentation population, but clustering
 * here runs only on the RELIABLE subset (see `clusterWithDurationGuard`) —
 * a few dozen segments on a short recording, where an absolute floor of 12
 * silently absorbs a genuine minority speaker instead of a noisy singleton.
 * The duration guard already is the noise gate the absorb was for. The knob
 * still exists in `clustering.ts` should calibration ever want it back —
 * relative to the population, never as an absolute count.
 */

export interface DiarizationRunDeps {
  /** Downloads/loads the diarization models, reporting 0..1 — production: `engine.diarizer().initialize`. */
  initialize: (onProgress: (fraction: number) => void) => Promise<void>;
  /**
   * Runs ONE ranged pass over the recording and returns the speaker timeline.
   * Production: `postHocRun` with only the diarization consumer configured.
   * Taking a thunk rather than audio is what lets an import reuse the pass its
   * transcription already ran (R2) while a meeting runs a second one (R17),
   * with one set of failure semantics for both.
   */
  runPass: (options: FinishDiarizationOptions) => Promise<SpeakerTimeline>;
}

export interface DiarizationRunInput {
  /** The finalized transcript to annotate. */
  segments: readonly TimedTextSegment[];
  /** Clustering config; defaults to auto with `DEFAULT_CLUSTER_THRESHOLD`. */
  clustering?: ClusterOptions;
  /**
   * The speaker count the user stated, removing the hardest unsupervised
   * decision — the count — entirely. Omit for automatic detection.
   */
  knownSpeakerCount?: number;
}

export interface DiarizationRunResult {
  /** The transcript with speakers attached (or all `null` on the SD-3 fallback). */
  aligned: AlignedSegment[];
  /** The speaker timeline (empty on fallback). */
  timeline: SpeakerTimeline;
  /** True if diarization ran; false if it was skipped/failed (SD-3 fallback used). */
  diarized: boolean;
  /** The failure, when `diarized` is false and it was due to an error (absent for the plain "no speech" case). */
  error?: unknown;
}

/** SD-3 fallback result: the plain transcript, no speakers. Exported because the import path builds its own result and must fail the same way. */
export function diarizationFallback(
  segments: readonly TimedTextSegment[],
  error?: unknown,
): DiarizationRunResult {
  return { aligned: alignTranscript(segments, []), timeline: [], diarized: false, error };
}

/** A successful result: the transcript aligned against the timeline the pass produced. */
export function diarizationResult(
  segments: readonly TimedTextSegment[],
  timeline: SpeakerTimeline,
): DiarizationRunResult {
  return { aligned: alignTranscript(segments, timeline), timeline, diarized: true };
}

/**
 * The clustering decisions, resolved once so both entry points make them
 * identically — an import's ride-along pass and a meeting's second pass must
 * not disagree about the threshold or the share floor.
 */
export function resolveFinishOptions(
  input: Pick<DiarizationRunInput, "clustering" | "knownSpeakerCount">,
): FinishDiarizationOptions {
  return {
    clustering: input.clustering ?? { mode: "auto", distanceThreshold: DEFAULT_CLUSTER_THRESHOLD },
    knownSpeakerCount: input.knownSpeakerCount,
  };
}

/**
 * Runs the pipeline. `onProgress` reports model-download progress (0..1). Never
 * throws — failures become the SD-3 fallback result.
 */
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
