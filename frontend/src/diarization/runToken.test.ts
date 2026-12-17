// Tested here because `diarization.worker.ts` cannot be loaded under Vitest.
import { describe, expect, it } from "vitest";
import { createRunTokenGate } from "./runToken";

describe("createRunTokenGate", () => {
  it("lets a run make its own calls", () => {
    const runs = createRunTokenGate();
    const token = runs.next();

    expect(() => runs.require(token, "segmentAndEmbedRange")).not.toThrow();
    expect(() => runs.require(token, "finishDiarization")).not.toThrow();
  });

  // Regression pinned: otherwise two recordings mix silently in one accumulator.
  it("refuses a call from a run the worker has already moved past", () => {
    const runs = createRunTokenGate();
    const first = runs.next();
    const second = runs.next();

    expect(() => runs.require(first, "segmentAndEmbedRange")).toThrow(/run-1.*run-2/);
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

    // `run-0` is the pre-run sentinel; `next()` always increments first.
    expect(runs.current()).toBe("run-0");
    expect(() => runs.require("run-1", "segmentAndEmbedRange")).toThrow();
  });
});
