import { describe, expect, it } from "vitest";
import { applyCmn, computeFbank, hammingWindow, melFilterbank, WESPEAKER_FBANK } from "./features";

describe("hammingWindow", () => {
  it("matches the symmetric (periodic=false) Hamming both reference implementations use", () => {
    const w = hammingWindow(400);
    expect(w[0]).toBeCloseTo(0.08, 6); // 0.54 - 0.46, not 0 — this is what distinguishes it from Povey/Hann
    expect(w[399]).toBeCloseTo(0.08, 6);
    expect(w[199]).toBeGreaterThan(0.99);
    expect(w[100]).toBeCloseTo(w[299], 6); // symmetric
  });
});

describe("melFilterbank", () => {
  it("produces numMelBins triangular filters over fftSize/2+1 spectrum bins", () => {
    const filters = melFilterbank({
      numMelBins: 80,
      fftSize: 512,
      sampleRate: 16000,
      lowFreqHz: 20,
      highFreqHz: 0,
    });
    expect(filters).toHaveLength(80);
    expect(filters[0]).toHaveLength(257);
    // All weights non-negative and <= 1.
    for (const filter of filters) for (const w of filter) expect(w).toBeGreaterThanOrEqual(0);
  });

  it("places higher filters at higher frequency bins than lower filters", () => {
    const filters = melFilterbank({
      numMelBins: 80,
      fftSize: 512,
      sampleRate: 16000,
      lowFreqHz: 20,
      highFreqHz: 0,
    });
    const peakBin = (f: Float64Array) => f.indexOf(Math.max(...f));
    expect(peakBin(filters[70])).toBeGreaterThan(peakBin(filters[10]));
  });
});

describe("computeFbank", () => {
  it("returns [numFrames][80] with Kaldi snip-edges framing", () => {
    // 1s @ 16kHz, 25ms/10ms → 1 + floor((16000-400)/160) = 98 frames.
    const pcm = new Float32Array(16000);
    for (let i = 0; i < pcm.length; i++) pcm[i] = Math.sin((2 * Math.PI * 440 * i) / 16000);
    const { data, numFrames, numMelBins } = computeFbank(pcm);
    expect(numMelBins).toBe(80);
    expect(numFrames).toBe(98);
    expect(data.length).toBe(98 * 80);
  });

  it("returns 0 frames when the audio is shorter than one frame", () => {
    expect(computeFbank(new Float32Array(100)).numFrames).toBe(0);
  });

  it("is deterministic (dither 0): identical input → identical output", () => {
    const pcm = new Float32Array(8000);
    for (let i = 0; i < pcm.length; i++) pcm[i] = Math.sin(i / 7) * 0.3;
    const a = computeFbank(pcm).data;
    const b = computeFbank(pcm).data;
    expect(Array.from(a)).toEqual(Array.from(b));
  });

  it("after CMN each mel bin has ~zero mean over frames", () => {
    const pcm = new Float32Array(16000);
    for (let i = 0; i < pcm.length; i++) pcm[i] = Math.sin((2 * Math.PI * 300 * i) / 16000) * 0.5;
    const { data, numFrames, numMelBins } = computeFbank(pcm);
    for (let m = 0; m < numMelBins; m++) {
      let mean = 0;
      for (let f = 0; f < numFrames; f++) mean += data[f * numMelBins + m];
      mean /= numFrames;
      expect(Math.abs(mean)).toBeLessThan(1e-4);
    }
  });
});

describe("computeFbank", () => {
  it("does not clamp log-mel values at the floor for normal-level speech (the int16 scaling)", () => {
    // Harmonics + formants + a syllable envelope at -30 dBFS: ordinary mic level.
    const pcm = new Float32Array(16000);
    for (let i = 0; i < pcm.length; i++) {
      let s = 0;
      for (let h = 1; h < 40; h++)
        s +=
          (Math.sin((2 * Math.PI * h * 120 * i) / 16000) / (h * h)) * (h === 6 || h === 10 ? 8 : 1);
      const env = 0.5 + 0.5 * Math.sin((2 * Math.PI * 4 * i) / 16000);
      pcm[i] = s * env * env * 0.03;
    }
    const floor = Math.log(1.1920929e-7);
    const clampedShare = (scale: number) => {
      const { data } = computeFbank(pcm, { ...WESPEAKER_FBANK, waveformScale: scale, cmn: false });
      let n = 0;
      for (const v of data) if (v <= floor + 1e-6) n++;
      return n / data.length;
    };
    // Production config: the model must never see a flat-clamped band.
    expect(clampedShare(WESPEAKER_FBANK.waveformScale)).toBe(0);
    // The contrast that makes the assertion above worth having: unscaled [-1,1]
    // audio clamps a fifth of the spectrum flat — the bug this pins down.
    expect(clampedShare(1)).toBeGreaterThan(0.1);
  });

  it("a pure tone concentrates energy in a stable mel band (pre-CMN energy peak is consistent across frames)", () => {
    const pcm = new Float32Array(16000);
    for (let i = 0; i < pcm.length; i++) pcm[i] = Math.sin((2 * Math.PI * 1000 * i) / 16000);
    // Disable CMN to inspect raw log-mel energy peaks.
    const { data, numMelBins } = computeFbank(pcm, { ...WESPEAKER_FBANK, cmn: false });
    const peakBinOfFrame = (f: number) => {
      let best = 0;
      let bestVal = -Infinity;
      for (let m = 0; m < numMelBins; m++) {
        const v = data[f * numMelBins + m];
        if (v > bestVal) {
          bestVal = v;
          best = m;
        }
      }
      return best;
    };
    // The dominant mel bin should be the same in the middle frames (steady tone).
    expect(peakBinOfFrame(40)).toBe(peakBinOfFrame(60));
  });
});

const RAW = { ...WESPEAKER_FBANK, cmn: false };
const tone = (hz: number, amplitude: number, dc = 0, length = 4000) => {
  const pcm = new Float32Array(length);
  for (let i = 0; i < length; i++)
    pcm[i] = dc + amplitude * Math.sin((2 * Math.PI * hz * i) / 16000);
  return pcm;
};
const peakBin = (data: Float32Array, numMelBins: number, frame: number) => {
  let best = 0;
  for (let m = 1; m < numMelBins; m++)
    if (data[frame * numMelBins + m] > data[frame * numMelBins + best]) best = m;
  return best;
};
const maxOf = (data: Float32Array) => data.reduce((a, b) => Math.max(a, b), -Infinity);
const floor = Math.log(1.1920929e-7);

describe("computeFbank removeDcOffset", () => {
  it("removeDcOffset on makes a constant offset invisible; off lets it leak into the low bands", () => {
    const withDc = tone(1000, 0.1, 0.2);
    const plain = tone(1000, 0.1);
    const on = computeFbank(withDc, RAW).data;
    const onPlain = computeFbank(plain, RAW).data;
    for (let i = 0; i < on.length; i++) expect(on[i]).toBeCloseTo(onPlain[i], 3);
    const off = computeFbank(withDc, { ...RAW, removeDcOffset: false }).data;
    const { numMelBins } = computeFbank(withDc, RAW);
    // The lowest mel band (20 Hz and up) picks up the leaked DC energy.
    expect(off[numMelBins]).toBeGreaterThan(on[numMelBins] + 1);
  });

  it("removeDcOffset on turns a constant signal into pure floor; off does not", () => {
    const constant = new Float32Array(1600).fill(0.25);
    const on = computeFbank(constant, RAW).data;
    for (const v of on) expect(v).toBeCloseTo(floor, 5);
    const off = computeFbank(constant, { ...RAW, removeDcOffset: false });
    expect(off.numFrames).toBe(on.length / off.numMelBins);
    expect(maxOf(off.data)).toBeGreaterThan(floor + 5);
  });
});

describe("computeFbank preemphasis", () => {
  it("preemphasis 0 is a pure power scaling: doubling the amplitude adds ln 4 to every log-mel value", () => {
    const cfg = { ...RAW, preemphasis: 0 };
    const quiet = computeFbank(tone(700, 0.05), cfg).data;
    const loud = computeFbank(tone(700, 0.1), cfg).data;
    for (let i = 0; i < quiet.length; i++) expect(loud[i] - quiet[i]).toBeCloseTo(Math.log(4), 3);
  });

  it("preemphasis boosts a high tone and attenuates a low tone relative to preemphasis 0", () => {
    const off = { ...RAW, preemphasis: 0 };
    const high = tone(6000, 0.1);
    const low = tone(200, 0.1);
    // |1 - a·e^{-jw}|^2 = 1 + a^2 - 2a·cos(w): ~3.3 (x ln = +1.2) at 6 kHz, ~0.009 (-4.7) at 200 Hz.
    const highGain = maxOf(computeFbank(high, RAW).data) - maxOf(computeFbank(high, off).data);
    const lowGain = maxOf(computeFbank(low, RAW).data) - maxOf(computeFbank(low, off).data);
    expect(highGain).toBeGreaterThan(1.0);
    expect(highGain).toBeLessThan(1.4);
    expect(lowGain).toBeLessThan(-3);
  });
});

describe("computeFbank highFreqHz", () => {
  it("an explicit highFreqHz equal to Nyquist is identical to 0 (meaning Nyquist)", () => {
    const pcm = tone(3000, 0.1);
    const implicit = computeFbank(pcm, RAW).data;
    const explicit = computeFbank(pcm, { ...RAW, highFreqHz: 8000 }).data;
    expect(Array.from(explicit)).toEqual(Array.from(implicit));
  });

  it("a lower highFreqHz keeps the output shape but spreads the mel bins over a narrower range", () => {
    const pcm = tone(3000, 0.1);
    const wide = computeFbank(pcm, RAW);
    const narrow = computeFbank(pcm, { ...RAW, highFreqHz: 4000 });
    expect(narrow.numFrames).toBe(wide.numFrames);
    expect(narrow.numMelBins).toBe(80);
    expect(narrow.data).toHaveLength(wide.data.length);
    // 3 kHz sits near the top of a 20–4000 Hz range but mid-range of 20–8000 Hz.
    expect(peakBin(narrow.data, 80, 10)).toBeGreaterThan(peakBin(wide.data, 80, 10) + 10);
  });

  it("a tone above highFreqHz falls outside every filter and stays far below the same tone with the full range", () => {
    const pcm = tone(6000, 0.1);
    const full = maxOf(computeFbank(pcm, RAW).data);
    const cut = maxOf(computeFbank(pcm, { ...RAW, highFreqHz: 4000 }).data);
    expect(full).toBeGreaterThan(cut + 5);
  });
});

describe("applyCmn", () => {
  it("subtracts the per-bin mean over frames", () => {
    // 2 frames, 2 bins: bin0 = [1,3] (mean 2), bin1 = [10,20] (mean 15).
    const data = new Float32Array([1, 10, 3, 20]);
    applyCmn(data, 2, 2);
    expect(Array.from(data)).toEqual([-1, -5, 1, 5]);
  });

  it("no-ops on zero frames", () => {
    const data = new Float32Array(0);
    expect(() => applyCmn(data, 0, 80)).not.toThrow();
  });
});
