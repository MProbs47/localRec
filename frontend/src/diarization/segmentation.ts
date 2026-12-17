/**
 * Segmentation wrapper (SD-1): finds local speech regions with
 * `onnx-community/pyannote-segmentation-3.0` via transformers.js. The
 * model+processor invocation is INJECTED as a `RunSegmentation` function
 * built in `diarization.worker.ts`; this module owns only the pure mapping
 * from the processor's raw `{start, end}` (seconds) regions to
 * `LocalSpeechSegment` (whole-recording ms) — unit-testable without
 * transformers.js, a model, or a GPU. We deliberately DROP pyannote's own
 * local speaker ids (per-10s-window, not globally consistent): each region
 * is just an embedding unit, and `clustering.ts` assigns the global speaker.
 *
 * **Windowed inference (10 s chunks).** `pyannote/segmentation-3.0` ingests
 * exactly 10 s of 16 kHz mono audio — feeding it a whole recording in one
 * pass produces garbage boundaries. `PyannoteSegmenter` slices the PCM into
 * consecutive 10 s windows (the last zero-padded to full length), runs the
 * injected model per window, offsets regions to global time, and
 * concatenates. Non-overlapping windows keep it simple: a turn spanning a
 * boundary splits into two adjacent regions that embed and cluster to the
 * same speaker anyway, since regions are used only as embedding units.
 *
 * Regions stay raw, deliberately unmerged: pyannote's post-processing emits
 * regions PER LOCAL SPEAKER, so neighbouring — even overlapping — regions
 * can belong to different speakers and would blend if merged, and fewer
 * regions starves the downstream clustering of the evidence its thresholds
 * are calibrated on.
 */
import type { LocalSpeechSegment } from "./DiarizationEngine";

/** transformers.js pyannote model+processor ONNX repo (non-gated). */
export const PYANNOTE_SEGMENTATION_MODEL_ID = "onnx-community/pyannote-segmentation-3.0";

/** Immutable commit SHA `PYANNOTE_SEGMENTATION_MODEL_ID` is pinned to (owner-supplied 2026-09-02); changing it makes every installation re-fetch the model once. */
export const PYANNOTE_SEGMENTATION_MODEL_REVISION = "733a93b6473d019a773298e08cefa686894b1854";

/** pyannote/segmentation-3.0's designed input length — it ingests 10 s of 16 kHz mono (model card). */
export const SEGMENTATION_WINDOW_SEC = 10;
/** The rate `audioDecode.ts` resamples to and the model expects. */
export const SEGMENTATION_SAMPLE_RATE = 16000;

/** One raw region from `post_process_speaker_diarization` — `start`/`end` in SECONDS. */
export interface RawSpeechRegion {
  start: number;
  end: number;
}

/** Runs the pyannote model+processor over 16 kHz mono PCM and returns raw speech regions (seconds). Injected. */
export type RunSegmentation = (pcm: Float32Array) => Promise<RawSpeechRegion[]>;

/**
 * Maps raw processor regions (seconds) to `LocalSpeechSegment[]` (ms): scales
 * to milliseconds, drops non-positive-length regions, and sorts by start.
 * Pure — the testable heart of this unit.
 */
export function mapToLocalSegments(regions: readonly RawSpeechRegion[]): LocalSpeechSegment[] {
  return regions
    .map((r) => ({ startMs: Math.round(r.start * 1000), endMs: Math.round(r.end * 1000) }))
    .filter((s) => s.endMs > s.startMs)
    .sort((a, b) => a.startMs - b.startMs);
}

/**
 * Runs the injected model over consecutive 10 s windows (see file header) and
 * maps the concatenated, globally-offset regions to `LocalSpeechSegment[]`.
 */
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
        // Offset window-local seconds to global time, and clamp to the real
        // audio length so a region the model emits into a zero-padded tail
        // (last window) collapses to zero length and is dropped by the mapper.
        regions.push({
          start: Math.min(r.start + offsetSec, maxSec),
          end: Math.min(r.end + offsetSec, maxSec),
        });
      }
    }
    return mapToLocalSegments(regions);
  }

  /** The `[start, start+window)` slice, zero-padded to a full window so the model always sees its designed 10 s input length. */
  #windowAt(pcm: Float32Array, start: number): Float32Array {
    const slice = pcm.subarray(start, Math.min(pcm.length, start + this.#windowSamples));
    if (slice.length === this.#windowSamples) return slice;
    const padded = new Float32Array(this.#windowSamples);
    padded.set(slice);
    return padded;
  }
}
