/**
 * Segmentation (SD-1, ADR-0008): the model call is INJECTED; this module maps raw regions to
 * `LocalSpeechSegment`. Pyannote's local speaker ids are DROPPED (per-window, not global) and
 * regions stay unmerged: they are per local speaker, so merging would blend speakers and starve clustering.
 */
import { SEGMENTATION_WINDOW_SEC } from "../audio/pcmRangeSource";
import type { LocalSpeechSegment } from "./DiarizationEngine";

export const PYANNOTE_SEGMENTATION_MODEL_ID = "onnx-community/pyannote-segmentation-3.0";

/** Immutable commit SHA (owner-supplied 2026-09-02); changing it makes every installation re-fetch the model once. */
export const PYANNOTE_SEGMENTATION_MODEL_REVISION = "733a93b6473d019a773298e08cefa686894b1854";

const SEGMENTATION_SAMPLE_RATE = 16000;

/** SECONDS. */
export interface RawSpeechRegion {
  start: number;
  end: number;
}

export type RunSegmentation = (pcm: Float32Array) => Promise<RawSpeechRegion[]>;

export function mapToLocalSegments(regions: readonly RawSpeechRegion[]): LocalSpeechSegment[] {
  return regions
    .map((r) => ({ startMs: Math.round(r.start * 1000), endMs: Math.round(r.end * 1000) }))
    .filter((s) => s.endMs > s.startMs)
    .sort((a, b) => a.startMs - b.startMs);
}

/** The model takes exactly 10 s: a whole recording in one pass gives garbage boundaries, so non-overlapping windows, last zero-padded. */
export class PyannoteSegmenter {
  readonly #run: RunSegmentation;
  readonly #sampleRate: number;
  readonly #windowSamples: number;

  constructor(
    run: RunSegmentation,
    windowSec: number = SEGMENTATION_WINDOW_SEC,
    sampleRate: number = SEGMENTATION_SAMPLE_RATE,
  ) {
    this.#run = run;
    this.#sampleRate = sampleRate;
    this.#windowSamples = Math.round(windowSec * sampleRate);
  }

  async segment(pcm: Float32Array): Promise<LocalSpeechSegment[]> {
    const maxSec = pcm.length / this.#sampleRate;
    const regions: RawSpeechRegion[] = [];
    for (let start = 0; start < pcm.length; start += this.#windowSamples) {
      const offsetSec = start / this.#sampleRate;
      const windowRegions = await this.#run(this.#windowAt(pcm, start));
      for (const r of windowRegions) {
        // Clamp to the real length: a region in the zero-padded tail collapses and the mapper drops it.
        regions.push({
          start: Math.min(r.start + offsetSec, maxSec),
          end: Math.min(r.end + offsetSec, maxSec),
        });
      }
    }
    return mapToLocalSegments(regions);
  }

  #windowAt(pcm: Float32Array, start: number): Float32Array {
    const slice = pcm.subarray(start, Math.min(pcm.length, start + this.#windowSamples));
    if (slice.length === this.#windowSamples) return slice;
    const padded = new Float32Array(this.#windowSamples);
    padded.set(slice);
    return padded;
  }
}
