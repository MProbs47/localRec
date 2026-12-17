/**
 * Fbank feature extraction (SD-1) — a pure, model-free port of the
 * Kaldi/torchaudio `compliance.kaldi.fbank` the WeSpeaker embedding model
 * expects on its `feats` input; WeSpeaker can't trace this through ONNX
 * export, so it is ALWAYS computed outside the graph, here.
 *
 * The parameters below are verified against the two reference
 * implementations for this exact ONNX export (transformers.js
 * `WeSpeakerFeatureExtractor` and pyannote.audio's
 * `ONNXWeSpeakerPretrainedSpeakerEmbedding.compute_fbank`): 16 kHz mono,
 * waveform scaled to int16 range, 80 log-mel bins (natural log, floor
 * FLT_EPSILON), 25 ms frame / 10 ms shift, **Hamming** window, 0.97
 * pre-emphasis, DC-offset removal, dither 0, per-utterance CMN.
 *
 * Two of those are load-bearing, not cosmetic:
 *  - `waveformScale` (32768). The log-mel floor is ABSOLUTE, so unscaled
 *    [-1, 1] audio pushes whole regions of the spectrum under the floor,
 *    clamping to one constant value — measured at 15–32% of log-mel values
 *    clamped on speech-like input, versus 0% scaled. Those are exactly the
 *    quiet/high-frequency cells that carry speaker identity.
 *  - The window. Kaldi's own default is Povey, but BOTH reference
 *    implementations for this export pass Hamming explicitly — so Hamming is
 *    what the deployed weights expect.
 *
 * Unit-tested for STRUCTURE and internal consistency; exact bit-parity with
 * torchaudio's fbank is only confirmable against the real model on hardware.
 */

export interface FbankConfig {
  sampleRate: number;
  numMelBins: number;
  frameLengthMs: number;
  frameShiftMs: number;
  lowFreqHz: number;
  /** Upper mel edge; `0` means Nyquist (sampleRate / 2). */
  highFreqHz: number;
  preemphasis: number;
  removeDcOffset: boolean;
  /**
   * Factor applied to the [-1, 1] PCM before framing, to reach the int16 range
   * Kaldi assumes. NOT cosmetic: the log-mel floor is absolute, so an unscaled
   * waveform clamps a large share of the spectrum flat (see file header).
   */
  waveformScale: number;
  /** Apply per-utterance mean normalization (per mel bin, over all frames). */
  cmn: boolean;
}

/** The fbank contract of `Wespeaker/wespeaker-voxceleb-resnet34-LM` (see file header for the reference implementations). */
export const WESPEAKER_FBANK: FbankConfig = {
  sampleRate: 16000,
  numMelBins: 80,
  frameLengthMs: 25,
  frameShiftMs: 10,
  lowFreqHz: 20,
  highFreqHz: 0,
  preemphasis: 0.97,
  removeDcOffset: true,
  waveformScale: 32768, // 2^15 — Kaldi compliance: 16-bit signed integer range.
  cmn: true,
};

/** Row-major `[numFrames][numMelBins]` fbank matrix ready to tensor-ize as the model's `feats` input. */
export interface FbankResult {
  data: Float32Array;
  numFrames: number;
  numMelBins: number;
}

const EPSILON = 1.1920929e-7; // FLT_EPSILON — Kaldi's log floor, avoids log(0).

/** Kaldi mel scale: `1127 * ln(1 + f/700)`. */
function hzToMel(hz: number): number {
  return 1127 * Math.log(1 + hz / 700);
}

/**
 * Symmetric (`periodic=false`) Hamming window of length `n`:
 * `0.54 - 0.46·cos(2πi/(n-1))` — what both reference implementations pass for
 * this model, rather than Kaldi's Povey default (see file header).
 */
export function hammingWindow(n: number): Float64Array {
  const w = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    w[i] = 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (n - 1));
  }
  return w;
}

export interface MelFilterbankOptions {
  numMelBins: number;
  fftSize: number;
  sampleRate: number;
  lowFreqHz: number;
  highFreqHz: number;
}

/** Weight of the triangle (`left`, `center`, `right`, in mel) at `mel`. */
function triangleWeight(mel: number, left: number, center: number, right: number): number {
  if (mel >= left && mel <= center) return (mel - left) / (center - left);
  if (mel > center && mel <= right) return (right - mel) / (right - center);
  return 0;
}

/**
 * Triangular mel filterbank: `numMelBins` filters over the `fftSize/2 + 1`
 * power-spectrum bins, peaks equally spaced in mel between `lowFreq` and
 * `highFreq`. Returned as `numMelBins` arrays of length `fftSize/2 + 1`.
 */
export function melFilterbank(options: MelFilterbankOptions): Float64Array[] {
  const { numMelBins, fftSize, sampleRate, lowFreqHz, highFreqHz } = options;
  const nyquist = sampleRate / 2;
  const highHz = highFreqHz > 0 ? highFreqHz : nyquist;
  const numSpectrumBins = fftSize / 2 + 1;
  const melLow = hzToMel(lowFreqHz);
  const melHigh = hzToMel(highHz);
  // numMelBins + 2 equally-spaced mel points → each filter uses a (left, center, right) triple.
  const melPoints = new Float64Array(numMelBins + 2);
  for (let i = 0; i < melPoints.length; i++) {
    melPoints[i] = melLow + ((melHigh - melLow) * i) / (numMelBins + 1);
  }

  // Center frequency (Hz) of each FFT spectrum bin.
  const binHz = (k: number) => (k * sampleRate) / fftSize;

  const filters: Float64Array[] = [];
  for (let m = 1; m <= numMelBins; m++) {
    const filter = new Float64Array(numSpectrumBins);
    for (let k = 0; k < numSpectrumBins; k++) {
      filter[k] = triangleWeight(
        hzToMel(binHz(k)),
        melPoints[m - 1],
        melPoints[m],
        melPoints[m + 1],
      );
    }
    filters.push(filter);
  }
  return filters;
}

/** Smallest power of two >= n. */
function nextPow2(n: number): number {
  let p = 1;
  while (p < n) p *= 2;
  return p;
}

/** In-place iterative radix-2 Cooley–Tukey FFT (`re`/`im` length must be a power of two). */
function fftInPlace(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  // Bit-reversal permutation.
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wRe = Math.cos(ang);
    const wIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let curRe = 1;
      let curIm = 0;
      for (let k = 0; k < len / 2; k++) {
        const aRe = re[i + k];
        const aIm = im[i + k];
        const bRe = re[i + k + len / 2] * curRe - im[i + k + len / 2] * curIm;
        const bIm = re[i + k + len / 2] * curIm + im[i + k + len / 2] * curRe;
        re[i + k] = aRe + bRe;
        im[i + k] = aIm + bIm;
        re[i + k + len / 2] = aRe - bRe;
        im[i + k + len / 2] = aIm - bIm;
        const nextRe = curRe * wRe - curIm * wIm;
        curIm = curRe * wIm + curIm * wRe;
        curRe = nextRe;
      }
    }
  }
}

/** One frame of `pcm` starting at `start`, scaled to the int16 range Kaldi assumes (see file header). */
function scaledFrame(
  pcm: Float32Array,
  start: number,
  frameLength: number,
  scale: number,
): Float64Array {
  const frame = new Float64Array(frameLength);
  for (let i = 0; i < frameLength; i++) frame[i] = pcm[start + i] * scale;
  return frame;
}

/** Subtract the frame mean (in place). */
function removeDcOffset(frame: Float64Array): void {
  const n = frame.length;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += frame[i];
  mean /= n;
  for (let i = 0; i < n; i++) frame[i] -= mean;
}

/** Pre-emphasis (Kaldi order: highest index first, sample 0 uses itself), in place. */
function preEmphasize(frame: Float64Array, coefficient: number): void {
  for (let i = frame.length - 1; i > 0; i--) frame[i] -= coefficient * frame[i - 1];
  frame[0] -= coefficient * frame[0];
}

/** Window the frame, zero-pad it into `re`/`im`, FFT, and return the power spectrum. */
function powerSpectrum(
  frame: Float64Array,
  window: Float64Array,
  re: Float64Array,
  im: Float64Array,
): Float64Array {
  re.fill(0);
  im.fill(0);
  for (let i = 0; i < frame.length; i++) re[i] = frame[i] * window[i];
  fftInPlace(re, im);
  const power = new Float64Array(re.length / 2 + 1);
  for (let k = 0; k < power.length; k++) power[k] = re[k] * re[k] + im[k] * im[k];
  return power;
}

/** Natural-log (floored) mel energies of one power spectrum, written into `out` from `offset`. */
function logMelEnergies(
  power: Float64Array,
  filters: Float64Array[],
  out: Float32Array,
  offset: number,
): void {
  for (let m = 0; m < filters.length; m++) {
    const filter = filters[m];
    let energy = 0;
    for (let k = 0; k < power.length; k++) energy += power[k] * filter[k];
    out[offset + m] = Math.log(Math.max(energy, EPSILON));
  }
}

/**
 * Computes the log-mel fbank matrix for one 16 kHz mono PCM buffer. Returns an
 * empty matrix (0 frames) when the audio is shorter than one frame (Kaldi
 * `snip_edges=true`: no partial trailing frame).
 */
export function computeFbank(
  pcm: Float32Array,
  config: FbankConfig = WESPEAKER_FBANK,
): FbankResult {
  const frameLength = Math.round((config.frameLengthMs / 1000) * config.sampleRate);
  const frameShift = Math.round((config.frameShiftMs / 1000) * config.sampleRate);
  const numMelBins = config.numMelBins;

  if (pcm.length < frameLength) return { data: new Float32Array(0), numFrames: 0, numMelBins };

  const numFrames = 1 + Math.floor((pcm.length - frameLength) / frameShift);
  const fftSize = nextPow2(frameLength);
  const window = hammingWindow(frameLength);
  const filters = melFilterbank({
    numMelBins,
    fftSize,
    sampleRate: config.sampleRate,
    lowFreqHz: config.lowFreqHz,
    highFreqHz: config.highFreqHz,
  });

  const out = new Float32Array(numFrames * numMelBins);
  const re = new Float64Array(fftSize);
  const im = new Float64Array(fftSize);

  for (let f = 0; f < numFrames; f++) {
    const frame = scaledFrame(pcm, f * frameShift, frameLength, config.waveformScale);
    if (config.removeDcOffset) removeDcOffset(frame);
    if (config.preemphasis !== 0) preEmphasize(frame, config.preemphasis);
    logMelEnergies(powerSpectrum(frame, window, re, im), filters, out, f * numMelBins);
  }

  if (config.cmn) applyCmn(out, numFrames, numMelBins);
  return { data: out, numFrames, numMelBins };
}

/** Per-utterance CMN: subtract each mel bin's mean over all frames (in place). */
export function applyCmn(data: Float32Array, numFrames: number, numMelBins: number): void {
  if (numFrames === 0) return;
  for (let m = 0; m < numMelBins; m++) {
    let mean = 0;
    for (let f = 0; f < numFrames; f++) mean += data[f * numMelBins + m];
    mean /= numFrames;
    for (let f = 0; f < numFrames; f++) data[f * numMelBins + m] -= mean;
  }
}
