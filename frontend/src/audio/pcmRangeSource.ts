// Pure half of the Range pipeline (R1, ADR-0004); `fileRangeReader.ts` is the adapter. Injected structural types: no WebCodecs under Vitest.
import { TARGET_SAMPLE_RATE } from "./audioDecode";
import { resampleLinear } from "./resample";

export { TARGET_SAMPLE_RATE };

/** pyannote/segmentation-3.0 ingests 10 s of 16 kHz mono. */
export const SEGMENTATION_WINDOW_SEC = 10;

/** A starting value, not a calibrated one; it is bounded by the source-rate accumulator (ADR-0004). */
export const DEFAULT_RANGE_LENGTH_SEC = 600;

/** KTD5: an off-grid boundary makes the segmenter zero-pad a partial window at every Seam. Never below one window. */
export function roundToSegmentationWindow(seconds: number): number {
  if (!(seconds > 0)) return SEGMENTATION_WINDOW_SEC;
  return Math.ceil(seconds / SEGMENTATION_WINDOW_SEC) * SEGMENTATION_WINDOW_SEC;
}

export function rangeCountFor(durationMs: number, rangeLengthSec: number): number {
  if (!(durationMs > 0)) return 0;
  return Math.max(1, Math.ceil(durationMs / 1000 / rangeLengthSec));
}

/** The structural slice of a decoded packet used here, so a plain object is a valid packet in Vitest. */
export interface DecodedSampleLike {
  /** In SECONDS, on the recording's global clock. */
  readonly timestamp: number;
  readonly sampleRate: number;
  readonly numberOfFrames: number;
  readonly numberOfChannels: number;
  allocationSize(options: { planeIndex: number; format: "f32-planar" }): number;
  copyTo(destination: Float32Array, options: { planeIndex: number; format: "f32-planar" }): void;
  /** Must always run: leaked WebCodecs handles starve the decoder. */
  close(): void;
}

/** Includes the packet straddling `startSec`, which is why placement is by timestamp. */
export type RangeSampleReader = (
  startSec: number,
  endSec: number,
) => AsyncIterable<DecodedSampleLike>;

export interface PcmRange {
  readonly index: number;
  readonly startMs: number;
  readonly endMs: number;
  readonly pcm: Float32Array;
  /** Set when the range is empty because reading FAILED, so the transcript gets a Gap marker (R19). */
  readonly error?: PcmRangeReadError;
}

/** `dispose()` must run even when a run fails; undisposed inputs accumulate. */
export interface PcmRangeSource {
  readonly durationMs: number;
  readonly rangeCount: number;
  ranges(): AsyncIterable<PcmRange>;
  dispose(): Promise<void>;
}

export interface ReadPcmRangesOptions {
  durationMs: number;
  read: RangeSampleReader;
  rangeLengthSec?: number;
  onProgress?: (fraction: number) => void;
  /** Injected so "once per range, not per packet" is assertable. */
  resample?: (
    input: Float32Array,
    inputSampleRate: number,
    outputSampleRate: number,
  ) => Float32Array;
}

const BYTES_PER_FLOAT32 = 4;

class RangeAccumulator {
  /** At the SOURCE rate, which bounds the range length (ADR-0004). */
  private mono: Float32Array | null = null;
  private scratch: Float32Array | null = null;
  private sourceRate = 0;
  /** One past the highest frame written, so a short final range is trimmed rather than zero-padded. */
  private written = 0;

  constructor(
    private readonly startSec: number,
    private readonly endSec: number,
  ) {}

  place(sample: DecodedSampleLike): void {
    const frames = sample.numberOfFrames;
    const channels = sample.numberOfChannels;
    if (!(frames > 0) || !(channels > 0) || !(sample.sampleRate > 0)) return;

    const mono = this.lockRateAndGetMono(sample.sampleRate);

    // Negative for the packet straddling the range start. Must stay after `lockRateAndGetMono`, which fixes `sourceRate`.
    const offset = Math.round((sample.timestamp - this.startSec) * this.sourceRate);
    const from = Math.max(0, -offset);
    const to = Math.min(frames, mono.length - offset);
    if (to <= from) return;

    const scratch = this.scratchFor(sample);

    // Mean of ALL channels, as `downmixToMono` and the worklet do.
    for (let channel = 0; channel < channels; channel++) {
      sample.copyTo(scratch, { planeIndex: channel, format: "f32-planar" });
      for (let i = from; i < to; i++) mono[offset + i] += scratch[i] / channels;
    }
    if (offset + to > this.written) this.written = offset + to;
  }

  toPcm(resample: NonNullable<ReadPcmRangesOptions["resample"]>): Float32Array {
    const { mono, written, sourceRate } = this;
    if (mono === null || written === 0) {
      // Always a FRESH array: transfers detach buffers, and a shared empty one would silently read as length 0 for every later range.
      return new Float32Array(0);
    }
    // Copy, not `subarray`, which would keep the whole accumulator alive.
    const filled = written === mono.length ? mono : mono.slice(0, written);
    return sourceRate === TARGET_SAMPLE_RATE
      ? filled
      : resample(filled, sourceRate, TARGET_SAMPLE_RATE);
  }

  private lockRateAndGetMono(sampleRate: number): Float32Array {
    if (this.mono === null) {
      this.sourceRate = sampleRate;
      this.mono = new Float32Array(
        Math.max(0, Math.round((this.endSec - this.startSec) * sampleRate)),
      );
    } else if (sampleRate !== this.sourceRate) {
      // Placement assumes one rate; a change would misplace every later frame.
      throw new Error(`sample rate changed mid-range: ${this.sourceRate} Hz → ${sampleRate} Hz`);
    }
    return this.mono;
  }

  private scratchFor(sample: DecodedSampleLike): Float32Array {
    const needed = Math.ceil(
      sample.allocationSize({ planeIndex: 0, format: "f32-planar" }) / BYTES_PER_FLOAT32,
    );
    if (this.scratch === null || this.scratch.length < needed) {
      this.scratch = new Float32Array(needed);
    }
    return this.scratch;
  }
}

/** R19: a range failure is contained inside the loop, since a generator cannot resume after it throws (ADR-0004). */
export async function* readPcmRanges(
  options: ReadPcmRangesOptions,
): AsyncGenerator<PcmRange, void, undefined> {
  const resample = options.resample ?? resampleLinear;
  const rangeSec = roundToSegmentationWindow(options.rangeLengthSec ?? DEFAULT_RANGE_LENGTH_SEC);
  const durationSec = options.durationMs / 1000;
  const rangeCount = rangeCountFor(options.durationMs, rangeSec);

  for (let index = 0; index < rangeCount; index++) {
    const startSec = index * rangeSec;
    const endSec = Math.min(startSec + rangeSec, durationSec);

    const acc = new RangeAccumulator(startSec, endSec);

    let failure: PcmRangeReadError | undefined;
    try {
      for await (const sample of options.read(startSec, endSec)) {
        try {
          acc.place(sample);
        } finally {
          // Runs on success, throw and consumer abandonment alike.
          sample.close();
        }
      }
    } catch (cause) {
      failure = new PcmRangeReadError(index, startSec, endSec, cause);
    }

    const span = { index, startMs: Math.round(startSec * 1000), endMs: Math.round(endSec * 1000) };

    if (failure) {
      // A partial range is dropped, never yielded: it would be transcribed as if it covered the whole span.
      options.onProgress?.((index + 1) / rangeCount);
      yield { ...span, pcm: new Float32Array(0), error: failure };
      continue;
    }

    const pcm = acc.toPcm(resample);

    options.onProgress?.((index + 1) / rangeCount);
    yield { ...span, pcm };
  }
}

/** Names the range so a failure hours into a run says WHERE. Mapped to the coded taxonomy by `fileRangeReader.ts`, which owns the diagnostic report. */
export class PcmRangeReadError extends Error {
  readonly rangeIndex: number;
  readonly startSec: number;
  readonly endSec: number;
  /** Attached to the FIRST failed range only; free of file names (public issues). */
  details?: string;

  constructor(rangeIndex: number, startSec: number, endSec: number, cause: unknown) {
    super(`range ${rangeIndex} (${startSec.toFixed(1)}–${endSec.toFixed(1)} s) could not be read`, {
      cause,
    });
    this.name = "PcmRangeReadError";
    this.rangeIndex = rangeIndex;
    this.startSec = startSec;
    this.endSec = endSec;
  }
}
