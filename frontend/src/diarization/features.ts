/**
 * Fbank features (SD-1): a port of Kaldi/torchaudio `compliance.kaldi.fbank`, always computed outside
 * the ONNX graph. Parameters follow the two reference implementations for this export (ADR-0008).
 * Load-bearing: `waveformScale` (the log-mel floor is ABSOLUTE) and the Hamming window (Kaldi's own
 * default is Povey). Tested for structure only; bit-parity with torchaudio needs the real model on hardware.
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
  /** To the int16 range Kaldi assumes; NOT cosmetic (see file header). */
  waveformScale: number;
  cmn: boolean;
}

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

/** Row-major `[numFrames][numMelBins]`. */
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

/** Symmetric (`periodic=false`) Hamming, not Kaldi's Povey default (see file header). */
export function hammingWindow(n: number): Float64Array {
  const w = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    w[i] = 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (n - 1));
  }
  return w;
}

export type MelFilterbankOptions = Pick<
  FbankConfig,
  "numMelBins" | "sampleRate" | "lowFreqHz" | "highFreqHz"
> & { fftSize: number };

function triangleWeight(mel: number, left: number, center: number, right: number): number {
  if (mel >= left && mel <= center) return (mel - left) / (center - left);
  if (mel > center && mel <= right) return (right - mel) / (right - center);
  return 0;
}

export function melFilterbank(options: MelFilterbankOptions): Float64Array[] {
  const { numMelBins, fftSize, sampleRate, lowFreqHz, highFreqHz } = options;
  const nyquist = sampleRate / 2;
  const highHz = highFreqHz > 0 ? highFreqHz : nyquist;
  const numSpectrumBins = fftSize / 2 + 1;
  const melLow = hzToMel(lowFreqHz);
  const melHigh = hzToMel(highHz);
  const melPoints = new Float64Array(numMelBins + 2);
  for (let i = 0; i < melPoints.length; i++) {
    melPoints[i] = melLow + ((melHigh - melLow) * i) / (numMelBins + 1);
  }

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

function nextPow2(n: number): number {
  let p = 1;
  while (p < n) p *= 2;
  return p;
}

/** In-place radix-2 FFT; the length must be a power of two. */
function fftInPlace(re: Float64Array, im: Float64Array): void {
  const n = re.length;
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

function removeDcOffset(frame: Float64Array): void {
  const n = frame.length;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += frame[i];
  mean /= n;
  for (let i = 0; i < n; i++) frame[i] -= mean;
}

/** Kaldi order: highest index first, sample 0 uses itself. */
function preEmphasize(frame: Float64Array, coefficient: number): void {
  for (let i = frame.length - 1; i > 0; i--) frame[i] -= coefficient * frame[i - 1];
  frame[0] -= coefficient * frame[0];
}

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

/** Shorter than one frame → 0 frames (Kaldi `snip_edges=true`: no partial trailing frame). */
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

export function applyCmn(data: Float32Array, numFrames: number, numMelBins: number): void {
  if (numFrames === 0) return;
  for (let m = 0; m < numMelBins; m++) {
    let mean = 0;
    for (let f = 0; f < numFrames; f++) mean += data[f * numMelBins + m];
    mean /= numFrames;
    for (let f = 0; f < numFrames; f++) data[f * numMelBins + m] -= mean;
  }
}
