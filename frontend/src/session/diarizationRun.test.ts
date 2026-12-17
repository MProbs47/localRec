import { describe, expect, it, vi } from "vitest";
import type { TimedTextSegment } from "../diarization/align";
import type { FinishDiarizationOptions } from "../diarization/diarize";
import { DEFAULT_CLUSTER_THRESHOLD } from "../diarization/diarize";
import type { SpeakerTimeline } from "../diarization/types";
import {
  diarizationFallback,
  diarizationResult,
  resolveFinishOptions,
  runDiarization,
} from "./diarizationRun";

const segments: TimedTextSegment[] = [
  { text: "hallo", startMs: 0, endMs: 1000 },
  { text: "gut", startMs: 1000, endMs: 2000 },
];

const timeline: SpeakerTimeline = [
  { startMs: 0, endMs: 1000, speaker: 0 },
  { startMs: 1000, endMs: 2000, speaker: 1 },
];

const noopDeps = {
  initialize: async () => {},
  runPass: async () => timeline,
};

describe("runDiarization", () => {
  it("loads the models, runs one ranged pass, then aligns the transcript against its timeline", async () => {
    const initialize = vi.fn(async () => {});
    const runPass = vi.fn(async () => timeline);

    const result = await runDiarization({ segments }, { initialize, runPass });

    expect(initialize).toHaveBeenCalledOnce();
    expect(runPass).toHaveBeenCalledOnce();
    expect(result.diarized).toBe(true);
    expect(result.aligned).toEqual([
      { text: "hallo", startMs: 0, endMs: 1000, speaker: 0 },
      { text: "gut", startMs: 1000, endMs: 2000, speaker: 1 },
    ]);
  });

  // No `min_cluster_size`: it absorbed a real minority speaker (hardware
  // test 01) — see the regression lock in `clustering.test.ts`.
  it("passes the default auto threshold (and no min_cluster_size) when no clustering is specified", async () => {
    const runPass = vi.fn(async (_options: FinishDiarizationOptions) => timeline);
    await runDiarization({ segments }, { ...noopDeps, runPass });

    expect(runPass.mock.calls[0][0]).toEqual({
      clustering: { mode: "auto", distanceThreshold: DEFAULT_CLUSTER_THRESHOLD },
      knownSpeakerCount: undefined,
    });
  });

  it("forwards the user-stated speaker count (round 5)", async () => {
    const runPass = vi.fn(async (_options: FinishDiarizationOptions) => timeline);
    await runDiarization({ segments, knownSpeakerCount: 2 }, { ...noopDeps, runPass });

    expect(runPass.mock.calls[0][0]).toMatchObject({ knownSpeakerCount: 2 });
  });
});

describe("runDiarization", () => {
  it("reports model-download progress", async () => {
    const ticks: number[] = [];
    await runDiarization(
      { segments },
      {
        ...noopDeps,
        async initialize(onProgress) {
          onProgress(0.5);
          onProgress(1);
        },
      },
      (f) => ticks.push(f),
    );
    expect(ticks).toEqual([0.5, 1]);
  });

  it("never starts a pass when the models could not be loaded", async () => {
    const runPass = vi.fn(async () => timeline);
    const result = await runDiarization(
      { segments },
      {
        runPass,
        async initialize() {
          throw new Error("model missing");
        },
      },
    );

    expect(runPass).not.toHaveBeenCalled();
    expect(result.diarized).toBe(false);
  });

  it("SD-3: a failed pass falls back to the plain transcript (speaker null), never throws", async () => {
    const boom = new Error("range 3 could not be read");
    const result = await runDiarization(
      { segments },
      {
        ...noopDeps,
        runPass: async () => {
          throw boom;
        },
      },
    );

    expect(result.diarized).toBe(false);
    expect(result.error).toBe(boom);
    expect(result.timeline).toEqual([]);
    expect(result.aligned.every((s) => s.speaker === null)).toBe(true);
    // The transcript text/timestamps are still intact.
    expect(result.aligned.map((s) => s.text)).toEqual(["hallo", "gut"]);
  });
});

/**
 * The two result builders and the options resolver are exported so the import
 * path — whose speaker pass rides along on the transcription's range pass and
 * therefore never calls `runDiarization` — produces byte-identical results and
 * makes byte-identical clustering decisions. Asserted here so a change to one
 * entry point cannot silently diverge from the other.
 */
describe("the pieces both entry points share", () => {
  it("resolveFinishOptions gives the same decisions whichever path asked", () => {
    // The import path calls it with nothing at all; the on-demand path calls it
    // through `runDiarization`. Both must land on the same threshold.
    expect(resolveFinishOptions({})).toEqual(
      resolveFinishOptions({ clustering: undefined, knownSpeakerCount: undefined }),
    );
    expect(resolveFinishOptions({ knownSpeakerCount: 3 })).toMatchObject({ knownSpeakerCount: 3 });
  });

  it("diarizationResult matches what runDiarization produces for the same timeline", async () => {
    const viaWrapper = await runDiarization({ segments }, noopDeps);
    expect(diarizationResult(segments, timeline)).toEqual(viaWrapper);
  });

  it("diarizationFallback keeps the transcript and drops every speaker", () => {
    const boom = new Error("nope");
    const result = diarizationFallback(segments, boom);

    expect(result.diarized).toBe(false);
    expect(result.error).toBe(boom);
    expect(result.timeline).toEqual([]);
    expect(result.aligned.map((s) => [s.text, s.speaker])).toEqual([
      ["hallo", null],
      ["gut", null],
    ]);
  });
});
