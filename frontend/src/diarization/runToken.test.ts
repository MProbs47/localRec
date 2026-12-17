/**
 * The rule the diarization worker enforces on every ranged call. Tested here
 * rather than in `diarization.worker.ts`, which imports transformers.js and
 * onnxruntime-web at module scope and therefore cannot be loaded under Vitest
 * at all — without this file the rule would be "asserted" only by reading it.
 */
import { describe, expect, it } from "vitest";
import { createRunTokenGate } from "./runToken";

describe("createRunTokenGate", () => {
  it("lets a run make its own calls", () => {
    const runs = createRunTokenGate();
    const token = runs.next();

    expect(() => runs.require(token, "segmentAndEmbedRange")).not.toThrow();
    expect(() => runs.require(token, "finishDiarization")).not.toThrow();
  });

  /**
   * The whole point. Without it the first run's remaining ranges are added to
   * the second run's accumulator and both answers are computed from a mixture
   * of two recordings — with nothing thrown and nothing to see.
   */
  it("refuses a call from a run the worker has already moved past", () => {
    const runs = createRunTokenGate();
    const first = runs.next();
    const second = runs.next();

    expect(() => runs.require(first, "segmentAndEmbedRange")).toThrow(/run-1.*run-2/);
    // The newer run is unaffected — this fails the stale call, it does not
    // wedge the worker.
    expect(() => runs.require(second, "segmentAndEmbedRange")).not.toThrow();
  });

  it("names the call, so a rejection says which step arrived late", () => {
    const runs = createRunTokenGate();
    const stale = runs.next();
    runs.next();

    expect(() => runs.require(stale, "finishDiarization")).toThrow(
      /diarization\.finishDiarization/,
    );
  });

  it("refuses a token no run ever handed out", () => {
    const runs = createRunTokenGate();
    runs.next();

    expect(() => runs.require("run-99", "segmentAndEmbedRange")).toThrow();
  });

  it("refuses every ranged call before the first run has begun", () => {
    const runs = createRunTokenGate();

    // `run-0` is the pre-run sentinel; no caller can hold it, because `next()`
    // is the only source of tokens and it always increments first.
    expect(runs.current()).toBe("run-0");
    expect(() => runs.require("run-1", "segmentAndEmbedRange")).toThrow();
  });
});
