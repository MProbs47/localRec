import { type DecodedSampleLike, type PcmRange, TARGET_SAMPLE_RATE } from "./pcmRangeSource";

export function packet(options: {
  startFrame: number;
  frames: number;
  sampleRate: number;
  channels?: number;
  /** Value written for channel `ch` at global frame `g`; defaults to `g` on every channel. */
  value?: (channel: number, globalFrame: number) => number;
}): DecodedSampleLike & { closed: number } {
  const { startFrame, frames, sampleRate } = options;
  const channels = options.channels ?? 1;
  const value = options.value ?? ((_channel, globalFrame) => globalFrame);
  return {
    timestamp: startFrame / sampleRate,
    sampleRate,
    numberOfFrames: frames,
    numberOfChannels: channels,
    closed: 0,
    allocationSize() {
      return frames * 4;
    },
    copyTo(destination, copyOptions) {
      if (destination.length < frames) throw new RangeError("Destination buffer is too small");
      for (let i = 0; i < frames; i++)
        destination[i] = value(copyOptions.planeIndex, startFrame + i);
    },
    close() {
      this.closed += 1;
    },
  };
}

/**
 * A reader that splits a recording into fixed-size packets and, like the real
 * one, yields the packet STRADDLING the range start plus everything up to the
 * first packet at or past the range end.
 */
export function fakeReader(options: {
  totalFrames: number;
  sampleRate: number;
  packetFrames: number;
  channels?: number;
  value?: (channel: number, globalFrame: number) => number;
}) {
  const emitted: (DecodedSampleLike & { closed: number })[] = [];
  const read = async function* (startSec: number, endSec: number) {
    const startFrame = startSec * options.sampleRate;
    const endFrame = endSec * options.sampleRate;
    for (let at = 0; at < options.totalFrames; at += options.packetFrames) {
      const frames = Math.min(options.packetFrames, options.totalFrames - at);
      // The last packet at or before the start, then everything before the end.
      if (at + frames <= startFrame) continue;
      if (at >= endFrame) break;
      const sample = packet({
        startFrame: at,
        frames,
        sampleRate: options.sampleRate,
        channels: options.channels,
        value: options.value,
      });
      emitted.push(sample);
      yield sample;
    }
  };
  return { read, emitted };
}

export async function collect(source: AsyncIterable<PcmRange>): Promise<PcmRange[]> {
  const out: PcmRange[] = [];
  for await (const range of source) out.push(range);
  return out;
}

export const RATE = TARGET_SAMPLE_RATE;

export function failingOnThirdRange(healthy: ReturnType<typeof fakeReader>["read"]) {
  let rangeSeen = -1;
  return async function* (startSec: number, endSec: number) {
    rangeSeen += 1;
    if (rangeSeen === 2) {
      // Half the range arrives, then the read dies — the failure a silently
      // short recording would otherwise hide.
      for await (const sample of healthy(startSec, startSec + (endSec - startSec) / 2))
        yield sample;
      throw new Error("disk read failed");
    }
    yield* healthy(startSec, endSec);
  };
}
