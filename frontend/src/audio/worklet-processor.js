/**
 * Cannot run in Node/jsdom; behaviour is a manual browser milestone. Mono is the
 * average of all channels, not channel 0. `resampleLinear` and `computeRms`
 * duplicate `resample.ts` and `worker/segmentation.ts` on purpose (the worklet
 * import graph is less proven): change the math in both places (ADR-0007).
 */

const TARGET_SAMPLE_RATE = 16000;

// VU level is computed here at the audio source: it must reflect the microphone, not transcription progress.
const RMS_SMOOTHING_MS = 100;

function computeRms(samples) {
  if (samples.length === 0) return 0;
  let sumSquares = 0;
  for (let i = 0; i < samples.length; i++) {
    sumSquares += samples[i] * samples[i];
  }
  return Math.sqrt(sumSquares / samples.length);
}

function resampleLinear(input, inputRate, outputRate) {
  if (inputRate === outputRate) {
    return input;
  }
  const ratio = inputRate / outputRate;
  const outputLength = Math.round(input.length / ratio);
  const output = new Float32Array(outputLength);
  for (let i = 0; i < outputLength; i++) {
    const sourcePosition = i * ratio;
    const indexLow = Math.floor(sourcePosition);
    const indexHigh = Math.min(indexLow + 1, input.length - 1);
    const fraction = sourcePosition - indexLow;
    output[i] = input[indexLow] + (input[indexHigh] - input[indexLow]) * fraction;
  }
  return output;
}

class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.smoothedRms = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0 || input[0].length === 0) {
      // No input yet: stay alive rather than emit silence or stop.
      return true;
    }

    const frameCount = input[0].length;
    const mono = new Float32Array(frameCount);
    for (let channel = 0; channel < input.length; channel++) {
      const channelData = input[channel];
      for (let i = 0; i < frameCount; i++) {
        mono[i] += channelData[i] / input.length;
      }
    }

    // Never assume 16 kHz: the browser/OS can hand back a different real rate than requested (KTD10).
    const resampled =
      sampleRate === TARGET_SAMPLE_RATE
        ? mono
        : resampleLinear(mono, sampleRate, TARGET_SAMPLE_RATE);

    // The alpha comes from this quantum's real duration, so the ~100 ms time constant holds at any sample rate (§7).
    const quantumSeconds = frameCount / sampleRate;
    const alpha = 1 - Math.exp(-quantumSeconds / (RMS_SMOOTHING_MS / 1000));
    this.smoothedRms += alpha * (computeRms(mono) - this.smoothedRms);

    // `pcm` is transferred, not copied (KTD4); `rms` is a plain number.
    this.port.postMessage({ pcm: resampled, rms: this.smoothedRms }, [resampled.buffer]);

    return true;
  }
}

registerProcessor("pcm-capture-processor", PcmCaptureProcessor);
