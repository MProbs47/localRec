/**
 * The diarization pipeline (KTD13, KTD6, ADR-0008): segment and embed per range, cluster once at
 * the end. There is no whole-recording entry point; a whole file is a run with one range.
 */
import { type ClusterOptions, clusterWithDurationGuard } from "./clustering";
import type { DiarizationEngine } from "./DiarizationEngine";
import type { SpeakerTimeline, SpeakerTurn } from "./types";

/** The rate `audio/pcmRangeSource.ts` resamples every range to. */
const DIARIZATION_SAMPLE_RATE = 16000;

/** Calibrated on real embeddings (ADR-0008): shorter segments embed noisily and inflate the speaker count. */
export const DEFAULT_MIN_RELIABLE_DURATION_MS = 1500;

/** Hardware-calibrated on ONE recording; pyannote's 0.7045 does not transfer (ADR-0008). */
export const DEFAULT_CLUSTER_THRESHOLD = 0.5;

/** Segments per model call (roadmap 1a); 16 is a middle ground pending on-device tuning. */
const DEFAULT_EMBED_BATCH_SIZE = 16;

/** Reasoned, NOT hardware-calibrated (ADR-0006): a real second voice holds tens of percent of speech time. */
export const DEFAULT_MIN_SPEAKER_SHARE = 0.1;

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

/** On the WHOLE recording's clock. */
interface AccumulatedSegment {
  startMs: number;
  endMs: number;
  embedding: Float32Array;
}

export interface RangedDiarizerOptions {
  sampleRate?: number;
  embedBatchSize?: number;
}

export interface FinishDiarizationOptions {
  clustering: ClusterOptions;
  minReliableDurationMs?: number;
  minSpeakerShare?: number;
  /** Overrides the automatic count decisions. */
  knownSpeakerCount?: number;
}

/** Segment and embed each range as it arrives, then cluster ONCE over the whole recording (KTD6, ADR-0008). */
export interface RangedDiarizer {
  /** Called at the start of every run: a run that inherited the previous embeddings would report the wrong speakers. */
  reset(): void;
  /** Offsets segments by `rangeStartMs` onto the recording's clock; an empty or speechless range adds nothing. */
  segmentAndEmbedRange(pcm: Float32Array, rangeStartMs: number): Promise<void>;
  finish(options: FinishDiarizationOptions): SpeakerTimeline;
  accumulated(): readonly AccumulatedSegment[];
}

interface EmbedSettings {
  sampleRate: number;
  batchSize: number;
}

async function embedRange(
  engine: DiarizationEngine,
  pcm: Float32Array,
  rangeStartMs: number,
  settings: EmbedSettings,
): Promise<AccumulatedSegment[]> {
  if (pcm.length === 0) return [];
  const segments = await engine.segment(pcm);
  if (segments.length === 0) return [];

  // Length-bucketed batches (roadmap 1a, minimal padding); results scatter back to original indices.
  // Bucketing is per RANGE, so embeddings differ slightly from a whole-file run (no length mask in
  // the pooling); speaker COUNT and timeline SHAPE must not change.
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

function clusterRecording(
  accumulated: readonly AccumulatedSegment[],
  finishOptions: FinishDiarizationOptions,
  onSpeakerPassStats?: (detail: string) => void,
): SpeakerTimeline {
  if (accumulated.length === 0) return [];

  // Time order is a precondition: a segment with no signal inherits its TEMPORAL neighbour's speaker (R10).
  const inTimeOrder = [...accumulated].sort((a, b) => a.startMs - b.startMs);

  const labels = clusterWithDurationGuard(
    inTimeOrder.map((s) => s.embedding),
    inTimeOrder.map((s) => s.endMs - s.startMs),
    {
      clustering: finishOptions.clustering,
      minReliableDurationMs:
        finishOptions.minReliableDurationMs ?? DEFAULT_MIN_RELIABLE_DURATION_MS,
      minSpeakerShare: finishOptions.minSpeakerShare ?? DEFAULT_MIN_SPEAKER_SHARE,
      knownSpeakerCount: finishOptions.knownSpeakerCount,
      // One journal detail per run: counts and durations only, no audio. The segment count is what R21's headroom is judged against.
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

  // KTD14; the merge also rejoins a turn split by a RANGE boundary (R9).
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
