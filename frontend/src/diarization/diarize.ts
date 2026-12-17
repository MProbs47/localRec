/**
 * The diarization pipeline: turns raw 16 kHz mono PCM into a global speaker
 * timeline by assembling the swappable `DiarizationEngine` with the pure
 * `clustering.ts` core. Post-hoc only (KTD13) — runs once after stop/import.
 *
 * segment → embed each region → cluster embeddings into global speakers →
 * merge adjacent same-speaker regions into one timeline. The only model work
 * is `engine.segment`/`engine.embedBatch`; everything else is pure, so the
 * whole assembly is testable with a fake engine.
 *
 * RANGED: audio arrives one range at a time, and the segment/embed half runs
 * per range while the clustering half runs once at the end (KTD6). There is
 * no whole-recording entry point — a whole file is simply a run with one
 * range, which is what keeps the two from drifting.
 */
import { type ClusterOptions, clusterWithDurationGuard } from "./clustering";
import type { DiarizationEngine } from "./DiarizationEngine";
import type { SpeakerTimeline, SpeakerTurn } from "./types";

/** 16 kHz — the rate `audio/pcmRangeSource.ts` resamples every range to and the diarization models expect. */
const DIARIZATION_SAMPLE_RATE = 16000;

/**
 * Default minimum segment duration (ms) to count as "reliable" for defining
 * speakers (see `clusterWithDurationGuard`). Short segments embed noisily; on a
 * real recording, clustering them directly produced far too many speakers.
 * Calibrated on real WeSpeaker embeddings (a 2-speaker meeting clustered
 * cleanly into 2 only once the sub-~1.5 s segments stopped defining speakers).
 */
export const DEFAULT_MIN_RELIABLE_DURATION_MS = 1500;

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
 * How many segments to embed per model call (roadmap 1a). Segments are length-
 * bucketed before batching (see `diarize`), so a batch's members are near-equal
 * length and the padding-to-max the embedder does is small. Larger batches
 * amortize more per-call WASM overhead but grow the padded tensor; 16 is a lean
 * middle ground pending on-device tuning.
 */
const DEFAULT_EMBED_BATCH_SIZE = 16;

/**
 * Default `minSpeakerShare` (see `clusterWithDurationGuard`): a phase-1 cluster
 * holding less than 10 % of the reliable speech time is folded into its nearest
 * neighbour instead of surviving as its own speaker.
 *
 * This is the RELATIVE replacement for pyannote's absolute `min_cluster_size`,
 * which does not transfer to this pipeline: a genuine second voice in a
 * conversation holds tens of percent of the speech, while a cluster split off
 * a few oddly-embedded segments holds only a few. 10% is reasoned from that
 * gap, NOT hardware-calibrated, and deliberately one number in one place,
 * easy to move.
 */
export const DEFAULT_MIN_SPEAKER_SHARE = 0.1;

/** Slices the PCM for a `[startMs, endMs)` region, clamped to the buffer bounds. */
function sliceByMs(
  pcm: Float32Array,
  startMs: number,
  endMs: number,
  sampleRate: number,
): Float32Array {
  const from = Math.max(0, Math.round((startMs / 1000) * sampleRate));
  const to = Math.min(pcm.length, Math.round((endMs / 1000) * sampleRate));
  return pcm.subarray(from, Math.max(from, to));
}

/** One accumulated segment: where it sits on the WHOLE recording's clock, and what it embedded to. */
interface AccumulatedSegment {
  startMs: number;
  endMs: number;
  embedding: Float32Array;
}

/** Options for the per-range half — everything the segment/embed step needs and the clustering does not. */
export interface RangedDiarizerOptions {
  /** PCM sample rate; defaults to `DIARIZATION_SAMPLE_RATE`. */
  sampleRate?: number;
  /** Segments embedded per model call (roadmap 1a); defaults to `DEFAULT_EMBED_BATCH_SIZE`. */
  embedBatchSize?: number;
}

/** Options for the finishing half — the clustering decisions, which are whole-recording decisions (KTD6). */
export interface FinishDiarizationOptions {
  /** How to group per-segment embeddings into speakers (auto threshold or fixed k). */
  clustering: ClusterOptions;
  /** See `clusterWithDurationGuard`; defaults to `DEFAULT_MIN_RELIABLE_DURATION_MS`. */
  minReliableDurationMs?: number;
  /** See `clusterWithDurationGuard`; defaults to `DEFAULT_MIN_SPEAKER_SHARE`. */
  minSpeakerShare?: number;
  /** User-stated speaker count — overrides the automatic count decisions. */
  knownSpeakerCount?: number;
}

/**
 * The accumulating pair a ranged run drives (KTD6): segment and
 * embed each range as it arrives, then cluster ONCE over the whole recording.
 *
 * **Why the split exists at all.** Ranges are produced on the main thread while
 * `segment`/`embedBatch` live only inside the diarization worker, and an async
 * iterable does not cross Comlink. So the worker keeps the accumulation and the
 * main thread pushes one range at a time.
 *
 * **Why clustering waits for the last range.** Speaker count and speaker share
 * are whole-recording decisions: the share floor is computed against the summed
 * total and the known-count reconciliation re-cuts the whole population. Both
 * would be corrupted by clustering per range. Cost is not the reason to wait —
 * one embedding is 256 floats, so a 4 h recording's worth is single-digit MB —
 * it is correctness.
 */
export interface RangedDiarizer {
  /**
   * Clears the accumulation. Called at the start of every run, explicitly:
   * the worker outlives a run, so a second run that inherited the first's
   * embeddings would report the wrong speakers with no visible cause.
   */
  reset(): void;
  /**
   * Segments and embeds one range, offsetting every segment by `rangeStartMs`
   * so the accumulation is on the recording's clock, not the range's. An empty
   * range, or one with no detected speech, contributes nothing.
   */
  segmentAndEmbedRange(pcm: Float32Array, rangeStartMs: number): Promise<void>;
  /** Clusters everything accumulated so far and returns the speaker timeline. Empty accumulation → empty timeline. */
  finish(options: FinishDiarizationOptions): SpeakerTimeline;
  /** What has been accumulated, in time order. Read-only — for diagnostics and tests. */
  accumulated(): readonly AccumulatedSegment[];
}

/** The knobs `embedRange` needs, resolved once per diarizer from `RangedDiarizerOptions`. */
interface EmbedSettings {
  sampleRate: number;
  batchSize: number;
}

/**
 * Segments and embeds one range, returning its segments on the recording's
 * clock (offset by `rangeStartMs`). An empty range, or one with no detected
 * speech, yields nothing.
 */
async function embedRange(
  engine: DiarizationEngine,
  pcm: Float32Array,
  rangeStartMs: number,
  settings: EmbedSettings,
): Promise<AccumulatedSegment[]> {
  if (pcm.length === 0) return [];
  const segments = await engine.segment(pcm);
  if (segments.length === 0) return [];

  // Embed in length-bucketed batches (roadmap 1a): order segments by
  // duration so each `embedBatch` groups near-equal-length regions (minimal
  // padding — see `embedding.ts`), run the model once per batch, and
  // scatter the results back to each segment's original index.
  //
  // The bucketing pool is now one RANGE's segments rather than the whole
  // recording's, so a batch's members are a little less uniform in length
  // and the padding-to-longest inside `embedBatch` differs slightly from a
  // whole-file run. Embeddings therefore differ from a whole-file run by a
  // small amount — deliberately not chased to bit-identity, because there is
  // no length mask in the pooling and never was. What must not change is the
  // speaker COUNT and the timeline SHAPE, which is what the acceptance
  // signal gates on.
  const order = segments
    .map((_, i) => i)
    .sort(
      (a, b) => segments[a].endMs - segments[a].startMs - (segments[b].endMs - segments[b].startMs),
    );
  const embeddings = new Array<Float32Array>(segments.length);
  for (let start = 0; start < order.length; start += settings.batchSize) {
    const chunk = order.slice(start, start + settings.batchSize);
    const slices = chunk.map((i) =>
      sliceByMs(pcm, segments[i].startMs, segments[i].endMs, settings.sampleRate),
    );
    const embs = await engine.embedBatch(slices);
    chunk.forEach((i, k) => {
      embeddings[i] = embs[k];
    });
  }

  return segments.map((segment, i) => ({
    startMs: segment.startMs + rangeStartMs,
    endMs: segment.endMs + rangeStartMs,
    embedding: embeddings[i],
  }));
}

/** Clusters every accumulated segment once and returns the merged speaker timeline. */
function clusterRecording(
  accumulated: readonly AccumulatedSegment[],
  finishOptions: FinishDiarizationOptions,
  onSpeakerPassStats?: (detail: string) => void,
): SpeakerTimeline {
  if (accumulated.length === 0) return [];

  // Time order is a precondition of the clustering, not a presentation
  // choice: a segment with no embedding signal inherits its TEMPORAL
  // neighbour's speaker (R10), which only works if the array is ordered.
  // Ranges arrive in order and each range's segments are already in order,
  // so this is a guarantee rather than a repair.
  const inTimeOrder = [...accumulated].sort((a, b) => a.startMs - b.startMs);

  // Duration-guarded: only reliable (long-enough) segments define the
  // speaker count; every segment is then labelled by its nearest speaker
  // centroid. One call, over every range's segments (KTD6).
  const labels = clusterWithDurationGuard(
    inTimeOrder.map((s) => s.embedding),
    inTimeOrder.map((s) => s.endMs - s.startMs),
    {
      clustering: finishOptions.clustering,
      minReliableDurationMs:
        finishOptions.minReliableDurationMs ?? DEFAULT_MIN_RELIABLE_DURATION_MS,
      minSpeakerShare: finishOptions.minSpeakerShare ?? DEFAULT_MIN_SPEAKER_SHARE,
      knownSpeakerCount: finishOptions.knownSpeakerCount,
      // One journal detail per run. A wrong speaker count is only
      // diagnosable ON HARDWARE (no model, no GPU in CI or the dev container), and
      // the numbers below say immediately whether phase 1 failed to separate the
      // voices or the share floor folded a real one away. Counts and durations
      // only — no audio, nothing that leaves the device. The segment count is
      // also the number R21's headroom is judged against, so it is recorded
      // here rather than estimated afterwards.
      onDiagnostics: (info) => {
        const secs = (list: readonly number[]) =>
          list.map((ms) => (ms / 1000).toFixed(1)).join(", ");
        onSpeakerPassStats?.(
          `segments=${info.segments} reliable=${info.reliable} known=${finishOptions.knownSpeakerCount ?? "auto"} ` +
            `phase1=[${secs(info.phase1DurationsMs)}]s → speakers=[${secs(info.keptDurationsMs)}]s`,
        );
      },
    },
  );

  // Attach speakers, then merge runs of the same speaker into single turns
  // (KTD14). That merge is also what lets a turn split by a RANGE boundary
  // come back as one turn, when both halves cluster to the same speaker (R9).
  const turns: SpeakerTurn[] = inTimeOrder.map((segment, i) => ({
    startMs: segment.startMs,
    endMs: segment.endMs,
    speaker: labels[i],
  }));

  return mergeAdjacentSameSpeaker(turns);
}

export function createRangedDiarizer(
  engine: DiarizationEngine,
  options: RangedDiarizerOptions = {},
  onSpeakerPassStats?: (detail: string) => void,
): RangedDiarizer {
  const settings: EmbedSettings = {
    sampleRate: options.sampleRate ?? DIARIZATION_SAMPLE_RATE,
    batchSize: Math.max(1, options.embedBatchSize ?? DEFAULT_EMBED_BATCH_SIZE),
  };
  let accumulated: AccumulatedSegment[] = [];

  return {
    reset() {
      accumulated = [];
    },

    accumulated() {
      return accumulated;
    },

    async segmentAndEmbedRange(pcm: Float32Array, rangeStartMs: number): Promise<void> {
      const segments = await embedRange(engine, pcm, rangeStartMs, settings);
      for (const segment of segments) accumulated.push(segment);
    },

    finish(finishOptions: FinishDiarizationOptions): SpeakerTimeline {
      return clusterRecording(accumulated, finishOptions, onSpeakerPassStats);
    },
  };
}

/**
 * Merges consecutive turns (time order) that share a speaker into one spanning
 * turn. This is also what lets a turn split by a RANGE boundary come back as
 * one turn when both halves cluster to the same speaker (R9).
 */
export function mergeAdjacentSameSpeaker(turns: readonly SpeakerTurn[]): SpeakerTimeline {
  const merged: SpeakerTurn[] = [];
  for (const turn of turns) {
    const last = merged[merged.length - 1];
    if (last && last.speaker === turn.speaker) {
      last.endMs = Math.max(last.endMs, turn.endMs);
    } else {
      merged.push({ ...turn });
    }
  }
  return merged;
}
