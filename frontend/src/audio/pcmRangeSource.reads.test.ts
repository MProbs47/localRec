import { describe, expect, it } from "vitest";
import { type DecodedSampleLike, PcmRangeReadError, readPcmRanges } from "./pcmRangeSource";
import { collect, fakeReader, packet, RATE } from "./pcmRangeSource.harness";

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
