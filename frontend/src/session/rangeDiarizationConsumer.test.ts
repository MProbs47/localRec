/**
 * The host half of the run-token rule (`diarization/runToken.ts` holds the
 * worker half). What matters here is WHERE the token is kept: per run, in the
 * consumer, rather than on `Engine`'s long-lived diarization handle — a token
 * stored there would be overwritten by a newer run and would then sign the
 * older run's calls with it, which is exactly the confusion the token exists to
 * stop.
 */
import { describe, expect, it, vi } from "vitest";
import type { Diarizer } from "../engine/engine";
import { createRangeDiarizationConsumer } from "./rangeDiarizationConsumer";

const FINISH_OPTIONS = { clustering: { mode: "auto" as const, distanceThreshold: 0.5 } };

function fakeDiarizer() {
  let sequence = 0;
  const calls: { call: string; token: string }[] = [];
  const diarizer: Diarizer = {
    initialize: vi.fn(async () => {}),
    beginRangedDiarization: vi.fn(async () => {
      sequence += 1;
      return `run-${sequence}`;
    }),
    segmentAndEmbedRange: vi.fn(async (token: string) => {
      calls.push({ call: "segmentAndEmbedRange", token });
    }),
    finishDiarization: vi.fn(async (token: string) => {
      calls.push({ call: "finish", token });
      return [];
    }),
  };
  return { diarizer, calls };
}

describe("createRangeDiarizationConsumer", () => {
  it("signs every call of a run with the token that run was given", async () => {
    const { diarizer, calls } = fakeDiarizer();
    const consumer = createRangeDiarizationConsumer(diarizer, { finishOptions: FINISH_OPTIONS });

    await consumer.begin();
    await consumer.segmentAndEmbedRange(new Float32Array(4), 0);
    await consumer.finish();

    expect(calls).toEqual([
      { call: "segmentAndEmbedRange", token: "run-1" },
      { call: "finish", token: "run-1" },
    ]);
  });

  /**
   * The overlap the token is for: a second pass beginning while the first is
   * between ranges. The first consumer must keep signing with `run-1`, so the
   * worker can refuse it instead of folding its ranges into `run-2`.
   */
  it("keeps each run on its own token when two passes overlap", async () => {
    const { diarizer, calls } = fakeDiarizer();
    const first = createRangeDiarizationConsumer(diarizer, { finishOptions: FINISH_OPTIONS });
    const second = createRangeDiarizationConsumer(diarizer, { finishOptions: FINISH_OPTIONS });

    await first.begin();
    await first.segmentAndEmbedRange(new Float32Array(4), 0);
    await second.begin(); // the newer run takes over the worker
    await first.segmentAndEmbedRange(new Float32Array(4), 600_000); // ...and this is now stale
    await second.segmentAndEmbedRange(new Float32Array(4), 0);

    expect(calls.map((c) => c.token)).toEqual(["run-1", "run-1", "run-2"]);
  });
});

describe("createRangeDiarizationConsumer", () => {
  it("runs `prepare` before beginning, so the models are loaded before the first range", async () => {
    const { diarizer } = fakeDiarizer();
    const order: string[] = [];
    const consumer = createRangeDiarizationConsumer(diarizer, {
      finishOptions: FINISH_OPTIONS,
      prepare: async () => {
        order.push("prepare");
      },
    });
    vi.mocked(diarizer.beginRangedDiarization).mockImplementation(async () => {
      order.push("begin");
      return "run-1";
    });

    await consumer.begin();

    expect(order).toEqual(["prepare", "begin"]);
  });

  it("counts ranges from zero for each run, so a second pass does not continue the first one’s bar", async () => {
    const { diarizer } = fakeDiarizer();
    const seen: number[] = [];
    const consumer = createRangeDiarizationConsumer(diarizer, {
      finishOptions: FINISH_OPTIONS,
      onRangeDone: (done) => seen.push(done),
    });

    await consumer.begin();
    await consumer.segmentAndEmbedRange(new Float32Array(4), 0);
    await consumer.segmentAndEmbedRange(new Float32Array(4), 600_000);
    await consumer.begin();
    await consumer.segmentAndEmbedRange(new Float32Array(4), 0);

    expect(seen).toEqual([1, 2, 1]);
  });

  it("refuses to feed a range before the run was begun, rather than sending a null token", async () => {
    const { diarizer } = fakeDiarizer();
    const consumer = createRangeDiarizationConsumer(diarizer, { finishOptions: FINISH_OPTIONS });

    await expect(consumer.segmentAndEmbedRange(new Float32Array(4), 0)).rejects.toThrow(
      /before beginRangedDiarization/,
    );
    expect(diarizer.segmentAndEmbedRange).not.toHaveBeenCalled();
  });
});
