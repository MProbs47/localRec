/**
 * The one seam every recording enters the pipeline through (plan 011, U1):
 * a whole file becomes **consecutive 16 kHz mono ranges**, and nothing
 * downstream ever sees the container, the codec, or the whole recording at
 * once.
 *
 * **Why ranges at all.** The retired whole-file decoder decoded a file in one
 * call, which costs several GB for a long interview — and Chromium reports
 * that allocation failure as `EncodingError: Unable to decode audio data`,
 * indistinguishable from a missing codec. File size does not predict the cost;
 * duration does. A recording read a time range at a time has a peak bounded by
 * one range, whatever the recording's length (R1).
 *
 * **This file is the pure half; `fileRangeReader.ts` is the adapter.**
 * Everything that decides anything — range arithmetic, the 10 s rounding, the
 * downmix, where a packet's frames belong, the trim at the tail, progress —
 * lives here behind two injected structural types (`DecodedSampleLike`,
 * `RangeSampleReader`), the same injected-seam discipline the retired
 * whole-file decoder used. That matters because the real reader hands us
 * WebCodecs `AudioData`, and there is no WebCodecs in Vitest: a fake emitting
 * known packets exercises every line below for real.
 *
 * **A packet's frames are placed by the packet's OWN timestamp, never by
 * concatenation order.** A range is not guaranteed to begin exactly where the
 * previous one ended: the reader yields the packet that *contains* the range
 * start (so its first frames belong to the previous range) and may run past
 * the range end, and upstream states the seek position "may be slightly off".
 * Anchoring on the timestamp and clipping to the range's own frame count makes
 * both harmless — every frame lands at its true global position exactly once,
 * so nothing is duplicated at a seam and nothing is dropped. The overhanging
 * frames are not carried in state; the next range re-reads that packet and
 * places them itself, which is the same outcome with no seam bookkeeping.
 *
 * **The accumulator is at the SOURCE rate and is the largest live object.**
 * At a 600 s range and 48 kHz that is ~115 MB (`600 × 48000 × 4 B`), against
 * ~38 MB for the same range at 16 kHz — so it, not the 16 kHz figure, is what
 * bounds the range-length choice. It is pre-allocated from the range's expected
 * frame count, because growing it per packet doubles the transient at exactly
 * the moment the budget is tightest.
 *
 * **Resampling happens once per range, not per packet.** Interpolating each
 * packet separately would put a seam at every packet boundary — hundreds per
 * range. `resampleLinear` (`resample.ts`) stays the resampler; the reader
 * library's own `AudioResampler` is not exported from its public API.
 */
import { TARGET_SAMPLE_RATE } from '../diarization/audioDecode';
import { SEGMENTATION_WINDOW_SEC } from '../diarization/segmentation';
import { resampleLinear } from './resample';

export { TARGET_SAMPLE_RATE };

/**
 * The starting range length in seconds. Deliberately a starting value, not a
 * calibrated one: the real figure comes from measuring the source-rate
 * accumulator on the owner's device (see the file header for why that term,
 * not the 16 kHz one, is what bounds it). Rounded up to a whole multiple of the
 * segmentation window before use.
 */
export const DEFAULT_RANGE_LENGTH_SEC = 600;

/**
 * Rounds a range length up to a whole multiple of the segmentation window
 * (KTD5). `PyannoteSegmenter.segment()` windows internally at
 * `SEGMENTATION_WINDOW_SEC` and zero-pads a partial final window, so a range
 * boundary off that grid adds a padded partial window at every seam — the
 * degradation `segmentation.ts`'s own header warns about. Never returns less
 * than one window.
 */
export function roundToSegmentationWindow(seconds: number): number {
  if (!(seconds > 0)) return SEGMENTATION_WINDOW_SEC;
  return Math.ceil(seconds / SEGMENTATION_WINDOW_SEC) * SEGMENTATION_WINDOW_SEC;
}

/** How many ranges of `rangeLengthSec` a recording of `durationMs` yields. A zero-length recording yields none. */
export function rangeCountFor(durationMs: number, rangeLengthSec: number): number {
  if (!(durationMs > 0)) return 0;
  return Math.max(1, Math.ceil(durationMs / 1000 / rangeLengthSec));
}

/**
 * The exact structural slice of a decoded audio packet this module needs —
 * deliberately not the reader library's `AudioSample` type, so a plain object
 * is a fully valid packet in Vitest. A real `AudioSample` satisfies it
 * structurally at runtime without being named here.
 */
export interface DecodedSampleLike {
  /** Presentation timestamp in SECONDS, on the recording's own global clock. */
  readonly timestamp: number;
  readonly sampleRate: number;
  /** Frames per channel in this packet. */
  readonly numberOfFrames: number;
  readonly numberOfChannels: number;
  /** Bytes needed to hold one plane — the destination below must be at least this large. */
  allocationSize(options: { planeIndex: number; format: 'f32-planar' }): number;
  copyTo(destination: Float32Array, options: { planeIndex: number; format: 'f32-planar' }): void;
  /** Releases the underlying WebCodecs handle. Leaking these starves the decoder. */
  close(): void;
}

/**
 * Yields the decoded packets overlapping `[startSec, endSec)` — including the
 * one that straddles `startSec`, which is why placement below is by timestamp.
 * The real implementation is `AudioSampleSink.samples()`; a fake generator
 * satisfies it in tests.
 */
export type RangeSampleReader = (startSec: number, endSec: number) => AsyncIterable<DecodedSampleLike>;

/** One range of the recording, already at 16 kHz mono. `pcm` is empty when the range covered no decodable audio. */
export interface PcmRange {
  /** 0-based position in the run — what a failure or a progress line names. */
  readonly index: number;
  /** Global start of this range on the recording's clock. */
  readonly startMs: number;
  /** Global end of this range on the recording's clock — the other half of the span a gap marker covers. */
  readonly endMs: number;
  readonly pcm: Float32Array;
  /**
   * Set when this range is empty because reading it FAILED, rather than because
   * it held no decodable audio. The run continues either way (R19); the two
   * cases are told apart here so the transcript can carry a gap marker for the
   * first and stay quiet about the second.
   */
  readonly error?: PcmRangeReadError;
}

/**
 * A whole recording, readable a range at a time. `dispose()` releases the
 * reader's stream handles and must run even when a run fails — undisposed
 * inputs accumulate across an import, an on-demand re-run and repeated
 * sessions in one page lifetime.
 */
export interface PcmRangeSource {
  readonly durationMs: number;
  /** How many ranges `ranges()` will yield — the denominator of "range 3 of 24". */
  readonly rangeCount: number;
  ranges(): AsyncIterable<PcmRange>;
  dispose(): Promise<void>;
}

export interface ReadPcmRangesOptions {
  /** The recording's total length, from the reader's precise duration. */
  durationMs: number;
  read: RangeSampleReader;
  /** Defaults to `DEFAULT_RANGE_LENGTH_SEC`; rounded up to the segmentation window either way. */
  rangeLengthSec?: number;
  /** 0..1, reported once per produced range and reaching 1 with the last one. */
  onProgress?: (fraction: number) => void;
  /** Injected only so "once per range, not once per packet" is directly assertable; defaults to `resampleLinear`. */
  resample?: (input: Float32Array, inputSampleRate: number, outputSampleRate: number) => Float32Array;
}

const BYTES_PER_FLOAT32 = 4;

/**
 * Reads `durationMs` of audio as consecutive 16 kHz mono ranges. Never holds
 * more than one range: the accumulator is rebuilt per range and dropped when
 * the range is yielded.
 *
 * **A read failure inside ONE range does not end the run** (R19; owner
 * decision, this round of review fixes). It is attached to that range as
 * `error`, the range is yielded empty, and the loop moves on. What it replaced:
 * the failure was thrown, so minute 187 being unreadable discarded the three
 * hours that had already been transcribed — while the status line for exactly
 * this case read "the run continues".
 *
 * **The containment has to live here, not in the caller.** A generator cannot
 * be resumed after it throws, so a caller that catches the rejection has no way
 * back into the loop; catching one range's failure at the top of the loop body
 * is the only place continuation is possible at all.
 *
 * Failing to obtain the packets for a range is per-range. A file whose
 * container is broken outright fails at `open` time, in `fileRangeReader.ts`,
 * and stays fatal there.
 */
export async function* readPcmRanges(options: ReadPcmRangesOptions): AsyncGenerator<PcmRange, void, undefined> {
  const resample = options.resample ?? resampleLinear;
  const rangeSec = roundToSegmentationWindow(options.rangeLengthSec ?? DEFAULT_RANGE_LENGTH_SEC);
  const durationSec = options.durationMs / 1000;
  const rangeCount = rangeCountFor(options.durationMs, rangeSec);

  for (let index = 0; index < rangeCount; index++) {
    const startSec = index * rangeSec;
    const endSec = Math.min(startSec + rangeSec, durationSec);

    /** Per-range state. Held in one record so the closure below can mutate it without fighting narrowing. */
    const acc: {
      /** Mono at the SOURCE rate — allocated once, at its expected size, on the first packet that arrives. */
      mono: Float32Array | null;
      /** Reused across packets and channels; only ever grows. */
      scratch: Float32Array | null;
      sourceRate: number;
      /** One past the highest frame index written, so a short final range is trimmed rather than zero-padded. */
      written: number;
    } = { mono: null, scratch: null, sourceRate: 0, written: 0 };

    const place = (sample: DecodedSampleLike): void => {
      const frames = sample.numberOfFrames;
      const channels = sample.numberOfChannels;
      if (!(frames > 0) || !(channels > 0) || !(sample.sampleRate > 0)) return;

      let mono = acc.mono;
      if (mono === null) {
        acc.sourceRate = sample.sampleRate;
        mono = new Float32Array(Math.max(0, Math.round((endSec - startSec) * acc.sourceRate)));
        acc.mono = mono;
      } else if (sample.sampleRate !== acc.sourceRate) {
        // Placement is arithmetic on one rate; a mid-track rate change would
        // silently misplace every frame after it.
        throw new Error(`sample rate changed mid-range: ${acc.sourceRate} Hz → ${sample.sampleRate} Hz`);
      }

      // Where this packet belongs inside the range, from its own timestamp.
      // Negative for the packet that straddles the range start.
      const offset = Math.round((sample.timestamp - startSec) * acc.sourceRate);
      const from = Math.max(0, -offset);
      const to = Math.min(frames, mono.length - offset);
      if (to <= from) return;

      const needed = Math.ceil(sample.allocationSize({ planeIndex: 0, format: 'f32-planar' }) / BYTES_PER_FLOAT32);
      let scratch = acc.scratch;
      if (scratch === null || scratch.length < needed) {
        scratch = new Float32Array(needed);
        acc.scratch = scratch;
      }

      // Arithmetic mean of ALL channels, matching `downmixToMono` and the live
      // capture worklet: a stereo recording hot on one side must not be
      // silently half-dropped.
      for (let channel = 0; channel < channels; channel++) {
        sample.copyTo(scratch, { planeIndex: channel, format: 'f32-planar' });
        for (let i = from; i < to; i++) mono[offset + i] += scratch[i] / channels;
      }
      if (offset + to > acc.written) acc.written = offset + to;
    };

    /** Set instead of thrown — see this function's header for why continuation has to happen here. */
    let failure: PcmRangeReadError | undefined;
    try {
      for await (const sample of options.read(startSec, endSec)) {
        try {
          place(sample);
        } finally {
          // These wrap WebCodecs `AudioData`. Leaking handles starves the
          // decoder, so the close runs whether placement succeeded, threw, or
          // the consumer abandoned the run mid-range.
          sample.close();
        }
      }
    } catch (cause) {
      failure = new PcmRangeReadError(index, startSec, endSec, cause);
    }

    const span = { index, startMs: Math.round(startSec * 1000), endMs: Math.round(endSec * 1000) };

    if (failure) {
      // Whatever was placed before the failure is dropped rather than yielded
      // as a partial range. A half-decoded range would be transcribed as if it
      // covered the whole span, so the transcript would carry the first half of
      // the audio under the timestamps of both halves — worse than an honest
      // gap, because nothing about it looks wrong.
      options.onProgress?.((index + 1) / rangeCount);
      yield { ...span, pcm: new Float32Array(0), error: failure };
      continue;
    }

    let pcm: Float32Array;
    const { mono, written, sourceRate } = acc;
    if (mono === null || written === 0) {
      // A FRESH empty array per range, never a shared module-level singleton.
      // Every consumer here transfers buffer ownership, and a transfer detaches
      // the buffer for the whole process — so one empty range handed to the
      // worker would have detached the singleton that every LATER empty range
      // was still going to be yielded as. The bug that hides behind that is
      // silent: a detached `Float32Array` reads as length 0, exactly like a
      // legitimately empty range.
      pcm = new Float32Array(0);
    } else {
      // `subarray` would keep the whole accumulator alive behind a short view,
      // so a trimmed tail is copied out instead.
      const filled = written === mono.length ? mono : mono.slice(0, written);
      pcm = sourceRate === TARGET_SAMPLE_RATE ? filled : resample(filled, sourceRate, TARGET_SAMPLE_RATE);
    }

    options.onProgress?.((index + 1) / rangeCount);
    yield { ...span, pcm };
  }
}

/**
 * A range that could not be read. Names the range so a failure three hours into
 * a run says WHERE — the alternative is a transcript that is quietly short.
 * Mapped to the user-facing coded taxonomy by `fileRangeReader.ts`, which is
 * the only place that owns the diagnostic report.
 */
export class PcmRangeReadError extends Error {
  readonly rangeIndex: number;
  readonly startSec: number;
  readonly endSec: number;

  constructor(rangeIndex: number, startSec: number, endSec: number, cause: unknown) {
    super(
      `range ${rangeIndex} (${startSec.toFixed(1)}–${endSec.toFixed(1)} s) could not be read`,
      { cause },
    );
    this.name = 'PcmRangeReadError';
    this.rangeIndex = rangeIndex;
    this.startSec = startSec;
    this.endSec = endSec;
  }
}
