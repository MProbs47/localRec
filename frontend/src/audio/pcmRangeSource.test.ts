import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_RANGE_LENGTH_SEC,
  type DecodedSampleLike,
  type PcmRange,
  PcmRangeReadError,
  rangeCountFor,
  readPcmRanges,
  roundToSegmentationWindow,
  TARGET_SAMPLE_RATE,
} from "./pcmRangeSource";

/**
 * A decoded packet the way the real reader hands one over, minus WebCodecs.
 * Every frame carries its own GLOBAL frame index as its value, so a range's
 * output can be checked position by position: `pcm[i]` must be the global
 * frame that belongs there, which is what proves placement, seam handling and
 * trimming at once.
 */
function packet(options: {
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
function fakeReader(options: {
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

async function collect(source: AsyncIterable<PcmRange>): Promise<PcmRange[]> {
  const out: PcmRange[] = [];
  for await (const range of source) out.push(range);
  return out;
}

describe("roundToSegmentationWindow", () => {
  it("rounds a range length up to a whole multiple of the 10 s segmentation window", () => {
    expect(roundToSegmentationWindow(600)).toBe(600);
    expect(roundToSegmentationWindow(601)).toBe(610);
    expect(roundToSegmentationWindow(45)).toBe(50);
  });

  it("never returns less than one window", () => {
    expect(roundToSegmentationWindow(0)).toBe(10);
    expect(roundToSegmentationWindow(-5)).toBe(10);
    expect(roundToSegmentationWindow(1)).toBe(10);
  });

  it("the default range length is already on the grid", () => {
    expect(roundToSegmentationWindow(DEFAULT_RANGE_LENGTH_SEC)).toBe(DEFAULT_RANGE_LENGTH_SEC);
  });
});

describe("rangeCountFor", () => {
  it("counts whole and partial ranges, and nothing for an empty recording", () => {
    expect(rangeCountFor(0, 10)).toBe(0);
    expect(rangeCountFor(10_000, 10)).toBe(1);
    expect(rangeCountFor(10_001, 10)).toBe(2);
    expect(rangeCountFor(25_000, 10)).toBe(3);
  });
});

// 16 kHz source, so `resampleLinear` is a passthrough and every asserted
// value is the global frame index itself.
const RATE = TARGET_SAMPLE_RATE;

function failingOnThirdRange(healthy: ReturnType<typeof fakeReader>["read"]) {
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

describe("readPcmRanges", () => {
  it("yields contiguous ranges whose frame counts match the requested length", async () => {
    const { read } = fakeReader({ totalFrames: 90 * RATE, sampleRate: RATE, packetFrames: 1024 });
    const ranges = await collect(readPcmRanges({ durationMs: 90_000, read, rangeLengthSec: 30 }));

    expect(ranges.map((r) => r.index)).toEqual([0, 1, 2]);
    expect(ranges.map((r) => r.startMs)).toEqual([0, 30_000, 60_000]);
    expect(ranges.map((r) => r.pcm.length)).toEqual([30 * RATE, 30 * RATE, 30 * RATE]);
  });

  it("splits a packet that straddles a boundary, dropping and duplicating nothing", async () => {
    // 1000-frame packets against a 10 s (160 000-frame) range: 160 000 / 1000
    // divides evenly, so shift the grid by making the packets 999 frames — now
    // every range boundary lands inside a packet.
    const totalFrames = 30 * RATE;
    const { read } = fakeReader({ totalFrames, sampleRate: RATE, packetFrames: 999 });
    const ranges = await collect(readPcmRanges({ durationMs: 30_000, read, rangeLengthSec: 10 }));

    expect(ranges).toHaveLength(3);
    // Stitching the ranges back together must reproduce the recording exactly:
    // frame g carries the value g, at position g.
    const stitched = new Float32Array(totalFrames);
    for (const range of ranges) {
      stitched.set(range.pcm, (range.startMs / 1000) * RATE);
    }
    const misplaced: { frame: number; got: number }[] = [];
    for (let g = 0; g < totalFrames; g++) {
      if (stitched[g] !== g) misplaced.push({ frame: g, got: stitched[g] });
    }
    expect(misplaced.slice(0, 5)).toEqual([]);
  });

  it("leaves the final range short rather than zero-padding it", async () => {
    const totalFrames = 25 * RATE;
    const { read } = fakeReader({ totalFrames, sampleRate: RATE, packetFrames: 1024 });
    const ranges = await collect(readPcmRanges({ durationMs: 25_000, read, rangeLengthSec: 10 }));

    expect(ranges.map((r) => r.pcm.length)).toEqual([10 * RATE, 10 * RATE, 5 * RATE]);
    // And the last frame is real audio, not padding.
    expect(ranges[2].pcm[5 * RATE - 1]).toBe(totalFrames - 1);
  });
});

describe("readPcmRanges", () => {
  it("trims the tail to what actually decoded when the container overstates the duration", async () => {
    // The container says 25 s; only 24.5 s of audio is there. The difference
    // must come back as a short range, never as half a second of silence that
    // Whisper would then be asked to transcribe.
    const totalFrames = 24.5 * RATE;
    const { read } = fakeReader({ totalFrames, sampleRate: RATE, packetFrames: 1024 });
    const ranges = await collect(readPcmRanges({ durationMs: 25_000, read, rangeLengthSec: 10 }));

    expect(ranges.map((r) => r.pcm.length)).toEqual([10 * RATE, 10 * RATE, 4.5 * RATE]);
    expect(ranges[2].pcm[ranges[2].pcm.length - 1]).toBe(totalFrames - 1);
  });

  it("rounds a requested range length up to the segmentation window", async () => {
    const { read } = fakeReader({ totalFrames: 40 * RATE, sampleRate: RATE, packetFrames: 1024 });
    // 12 s asked for → 20 s used, so a 40 s recording is 2 ranges, not 4.
    const ranges = await collect(readPcmRanges({ durationMs: 40_000, read, rangeLengthSec: 12 }));

    expect(ranges.map((r) => r.startMs)).toEqual([0, 20_000]);
    expect(ranges.map((r) => r.pcm.length)).toEqual([20 * RATE, 20 * RATE]);
  });

  it("downmixes multi-channel audio as the mean of all channels", async () => {
    // Hot on one side only: channel 0 silent, channel 1 at 1. The mean is 0.5;
    // "keep channel 0" would return silence and "sum" would return 1.
    const { read } = fakeReader({
      totalFrames: 10 * RATE,
      sampleRate: RATE,
      packetFrames: 1024,
      channels: 2,
      value: (channel) => (channel === 0 ? 0 : 1),
    });
    const [range] = await collect(readPcmRanges({ durationMs: 10_000, read, rangeLengthSec: 10 }));

    expect(range.pcm[0]).toBeCloseTo(0.5, 6);
    expect(range.pcm[range.pcm.length - 1]).toBeCloseTo(0.5, 6);
  });
});

describe("readPcmRanges", () => {
  it("resamples once per range, not once per packet", async () => {
    const packetFrames = 1024;
    const totalFrames = 20 * 48_000;
    const { read } = fakeReader({ totalFrames, sampleRate: 48_000, packetFrames });
    const resample = vi.fn((input: Float32Array) => new Float32Array(Math.round(input.length / 3)));

    const ranges = await collect(
      readPcmRanges({ durationMs: 20_000, read, rangeLengthSec: 10, resample }),
    );

    // Two ranges, and far more than two packets — one resample each.
    expect(ranges).toHaveLength(2);
    expect(totalFrames / packetFrames).toBeGreaterThan(100);
    expect(resample).toHaveBeenCalledTimes(2);
    expect(resample.mock.calls.map((call) => call[0].length)).toEqual([10 * 48_000, 10 * 48_000]);
  });

  it("allocates the source-rate accumulator once per range, at its expected size", async () => {
    const { read } = fakeReader({
      totalFrames: 20 * 48_000,
      sampleRate: 48_000,
      packetFrames: 1024,
    });

    const RealFloat32Array = Float32Array;
    const allocated: number[] = [];
    class Recording extends RealFloat32Array {
      constructor(length: number) {
        super(length);
        allocated.push(this.length);
      }
    }
    globalThis.Float32Array = Recording as unknown as typeof Float32Array;
    try {
      await collect(readPcmRanges({ durationMs: 20_000, read, rangeLengthSec: 10 }));
    } finally {
      globalThis.Float32Array = RealFloat32Array;
    }

    // Exactly one buffer per range at the range's expected frame count. Growing
    // per packet would show hundreds of ever-larger allocations instead.
    const rangeSized = allocated.filter((length) => length >= 10 * 48_000);
    expect(rangeSized).toEqual([10 * 48_000, 10 * 48_000]);
  });
});

describe("readPcmRanges", () => {
  it("closes every sample it is handed", async () => {
    const { read, emitted } = fakeReader({
      totalFrames: 20 * RATE,
      sampleRate: RATE,
      packetFrames: 1024,
    });
    await collect(readPcmRanges({ durationMs: 20_000, read, rangeLengthSec: 10 }));

    expect(emitted.length).toBeGreaterThan(10);
    expect(emitted.every((sample) => sample.closed === 1)).toBe(true);
  });

  it("closes the sample in flight when placing it throws, and marks the range failed", async () => {
    const handed: ReturnType<typeof packet>[] = [];
    const read = async function* () {
      const bad = packet({ startFrame: 0, frames: 1024, sampleRate: RATE });
      bad.copyTo = () => {
        throw new Error("decoder handle went away");
      };
      handed.push(bad);
      yield bad;
    };

    const ranges = await collect(readPcmRanges({ durationMs: 20_000, read, rangeLengthSec: 10 }));

    expect(ranges[0].error).toBeInstanceOf(PcmRangeReadError);
    // Both ranges are attempted now that a failure no longer ends the run, and
    // every handle handed over is released — leaking these starves the decoder.
    expect(handed).toHaveLength(2);
    expect(handed.every((sample) => sample.closed === 1)).toBe(true);
  });
});

describe("readPcmRanges", () => {
  /**
   * R19, owner decision: a range that cannot be read must not cost the rest of
   * the run. This used to throw out of the generator, so minute 187 of a four
   * hour recording being unreadable discarded the three hours already
   * transcribed — while the status line for exactly this case read "the run
   * continues". A generator cannot be resumed after it throws, so the
   * containment has to be inside the loop; that is what this pins.
   */
  it("keeps going past a mid-stream read failure, marking that range and only that range", async () => {
    const { read: healthy, emitted } = fakeReader({
      totalFrames: 40 * RATE,
      sampleRate: RATE,
      packetFrames: 1024,
    });
    const read = failingOnThirdRange(healthy);

    const ranges = await collect(readPcmRanges({ durationMs: 40_000, read, rangeLengthSec: 10 }));

    // Every range is still yielded, in order, with its place on the clock.
    expect(ranges.map((r) => r.index)).toEqual([0, 1, 2, 3]);
    expect(ranges.map((r) => r.startMs)).toEqual([0, 10_000, 20_000, 30_000]);

    const failed = ranges[2];
    expect(failed.error).toBeInstanceOf(PcmRangeReadError);
    expect(failed.error?.rangeIndex).toBe(2);
    expect(failed.error?.message).toContain("range 2");
    // The half that DID decode is dropped rather than yielded as if it covered
    // the whole span — a partial range would put the first half of the audio
    // under the timestamps of both halves, which nothing downstream could spot.
    expect(failed.pcm.length).toBe(0);

    // The range AFTER the failure is whole, and no other range is marked.
    expect(ranges.filter((r) => r.error)).toHaveLength(1);
    expect(ranges[3].pcm.length).toBe(10 * RATE);
    // Nothing leaks, not even on the failing range.
    expect(emitted.every((sample) => sample.closed === 1)).toBe(true);
  });
});

describe("readPcmRanges", () => {
  it("gives each failed range its own empty buffer, so one transfer cannot empty the next", async () => {
    const read = (): AsyncIterable<DecodedSampleLike> => ({
      [Symbol.asyncIterator]: () => ({
        next: () => Promise.reject(new Error("the decoder is gone")),
      }),
    });

    const ranges = await collect(readPcmRanges({ durationMs: 30_000, read, rangeLengthSec: 10 }));

    expect(ranges.map((r) => r.error?.rangeIndex)).toEqual([0, 1, 2]);
    expect(new Set(ranges.map((r) => r.pcm.buffer)).size).toBe(3);
  });

  it("closes everything it read when the consumer abandons the run", async () => {
    const { read, emitted } = fakeReader({
      totalFrames: 40 * RATE,
      sampleRate: RATE,
      packetFrames: 1024,
    });

    for await (const range of readPcmRanges({ durationMs: 40_000, read, rangeLengthSec: 10 })) {
      if (range.index === 1) break;
    }

    expect(emitted.length).toBeGreaterThan(10);
    expect(emitted.every((sample) => sample.closed === 1)).toBe(true);
  });

  it("reports progress once per range and reaches 1 exactly once", async () => {
    const { read } = fakeReader({ totalFrames: 40 * RATE, sampleRate: RATE, packetFrames: 1024 });
    const seen: number[] = [];

    await collect(
      readPcmRanges({
        durationMs: 40_000,
        read,
        rangeLengthSec: 10,
        onProgress: (f) => seen.push(f),
      }),
    );

    expect(seen).toEqual([0.25, 0.5, 0.75, 1]);
    expect(seen.filter((f) => f === 1)).toHaveLength(1);
  });
});

describe("readPcmRanges", () => {
  it("retains one range at a time, not one per range read so far", async () => {
    const { read } = fakeReader({ totalFrames: 40 * RATE, sampleRate: RATE, packetFrames: 1024 });
    const ranges = await collect(readPcmRanges({ durationMs: 40_000, read, rangeLengthSec: 10 }));

    // Each range owns its own buffer — nothing is a view into one growing
    // accumulator that the whole run would have to keep alive.
    const buffers = new Set(ranges.map((range) => range.pcm.buffer));
    expect(buffers.size).toBe(ranges.length);
    expect(ranges.every((range) => range.pcm.byteLength === range.pcm.buffer.byteLength)).toBe(
      true,
    );
  });

  it("yields an empty range rather than a gap when a stretch decodes to nothing", async () => {
    const { read: healthy } = fakeReader({
      totalFrames: 30 * RATE,
      sampleRate: RATE,
      packetFrames: 1024,
    });
    const read = async function* (startSec: number, endSec: number) {
      if (startSec === 10) return; // this stretch yields no packets at all
      yield* healthy(startSec, endSec);
    };

    const ranges = await collect(readPcmRanges({ durationMs: 30_000, read, rangeLengthSec: 10 }));

    // The range still exists, so indices and start times stay aligned with the
    // recording's clock — it is simply empty.
    expect(ranges.map((r) => r.startMs)).toEqual([0, 10_000, 20_000]);
    expect(ranges[1].pcm.length).toBe(0);
    expect(ranges[2].pcm[0]).toBe(20 * RATE);
  });
});

describe("readPcmRanges", () => {
  it("ignores packets with no frames, no channels or no sample rate, but still closes them", async () => {
    const valid = (startFrame: number) => packet({ startFrame, frames: 1000, sampleRate: RATE });
    const handed = [
      { ...packet({ startFrame: 0, frames: 1000, sampleRate: RATE }), numberOfFrames: 0 },
      { ...packet({ startFrame: 0, frames: 1000, sampleRate: RATE }), numberOfChannels: 0 },
      { ...packet({ startFrame: 0, frames: 1000, sampleRate: RATE }), sampleRate: 0 },
      { ...packet({ startFrame: 0, frames: 1000, sampleRate: RATE }), sampleRate: Number.NaN },
      valid(0),
      // After a real packet fixed the rate, a rate-0 packet is skipped, not a rate change.
      { ...valid(1000), sampleRate: 0 },
      valid(1000),
    ];
    const read = async function* () {
      yield* handed;
    };

    const [range] = await collect(readPcmRanges({ durationMs: 10_000, read, rangeLengthSec: 10 }));

    expect(range.error).toBeUndefined();
    expect(range.pcm).toHaveLength(2000);
    expect([range.pcm[0], range.pcm[999], range.pcm[1000], range.pcm[1999]]).toEqual([
      0, 999, 1000, 1999,
    ]);
    expect(handed.every((sample) => sample.closed === 1)).toBe(true);
  });

  it("yields an empty range without an error when every packet is unusable", async () => {
    const read = async function* () {
      yield { ...packet({ startFrame: 0, frames: 1000, sampleRate: RATE }), numberOfFrames: 0 };
    };

    const [range] = await collect(readPcmRanges({ durationMs: 10_000, read, rangeLengthSec: 10 }));

    expect(range.error).toBeUndefined();
    expect(range.pcm).toHaveLength(0);
  });
});

describe("readPcmRanges", () => {
  it("turns a sample-rate change inside one range into a Gap and carries on with the next range", async () => {
    const handed: ReturnType<typeof packet>[] = [];
    const read = async function* (startSec: number) {
      const rate = startSec === 0 ? RATE : 8_000;
      const first = packet({ startFrame: startSec * rate, frames: 1000, sampleRate: rate });
      // Same range, same timestamp scale, but the rate flips mid-range on range 0.
      const second = packet({
        startFrame: startSec * rate + 1000,
        frames: 1000,
        sampleRate: startSec === 0 ? 48_000 : rate,
      });
      handed.push(first, second);
      yield first;
      yield second;
    };

    const ranges = await collect(readPcmRanges({ durationMs: 20_000, read, rangeLengthSec: 10 }));

    expect(ranges.map((r) => r.index)).toEqual([0, 1]);
    expect(ranges[0].error).toBeInstanceOf(PcmRangeReadError);
    expect(ranges[0].error?.rangeIndex).toBe(0);
    expect(ranges[0].error?.cause).toEqual(
      new Error("sample rate changed mid-range: 16000 Hz → 48000 Hz"),
    );
    // What was placed before the change is dropped, not yielded as a partial range.
    expect(ranges[0].pcm).toHaveLength(0);
    // The next range keeps its own rate: a change is judged per range, not per run.
    expect(ranges[1].error).toBeUndefined();
    expect(ranges[1].pcm.length).toBeGreaterThan(0);
    expect(handed.every((sample) => sample.closed === 1)).toBe(true);
  });
});

describe("readPcmRanges", () => {
  it("places packets that arrive out of order by timestamp and trims to the highest frame written", async () => {
    const read = async function* () {
      // The later packet first; the earlier one must neither shorten the range
      // nor be lost.
      yield packet({ startFrame: 1000, frames: 1000, sampleRate: RATE });
      yield packet({ startFrame: 0, frames: 1000, sampleRate: RATE });
    };

    const [range] = await collect(readPcmRanges({ durationMs: 10_000, read, rangeLengthSec: 10 }));

    expect(range.error).toBeUndefined();
    expect(range.pcm).toHaveLength(2000);
    expect([range.pcm[0], range.pcm[999], range.pcm[1000], range.pcm[1999]]).toEqual([
      0, 999, 1000, 1999,
    ]);
  });

  it("yields nothing for a zero-length recording", async () => {
    const read = async function* () {};
    expect(await collect(readPcmRanges({ durationMs: 0, read }))).toEqual([]);
  });
});
