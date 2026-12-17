import { describe, expect, it } from "vitest";
import {
  type ClusterDiagnostics,
  type ClusterOptions,
  clusterEmbeddings,
  clusterWithDurationGuard,
  cosineDistance,
} from "./clustering";
import { v } from "./clustering.harness";
import {
  DEFAULT_CLUSTER_THRESHOLD,
  DEFAULT_MIN_RELIABLE_DURATION_MS,
  DEFAULT_MIN_SPEAKER_SHARE,
} from "./diarize";

describe("cosineDistance", () => {
  it("is 0 for identical direction, 1 for orthogonal, 2 for opposite", () => {
    expect(cosineDistance(v(1, 0), v(1, 0))).toBeCloseTo(0);
    expect(cosineDistance(v(1, 0), v(0, 1))).toBeCloseTo(1);
    expect(cosineDistance(v(1, 0), v(-1, 0))).toBeCloseTo(2);
  });

  it("ignores magnitude (direction only)", () => {
    expect(cosineDistance(v(2, 0), v(9, 0))).toBeCloseTo(0);
  });

  it("treats a zero-norm vector as maximally ambiguous (distance 1, never NaN)", () => {
    const d = cosineDistance(v(0, 0), v(1, 1));
    expect(Number.isNaN(d)).toBe(false);
    expect(d).toBe(1);
  });
});

describe("clusterEmbeddings", () => {
  it("returns [] for empty input and [0] for a single embedding", () => {
    expect(clusterEmbeddings([], { mode: "auto", distanceThreshold: 0.5 })).toEqual([]);
    expect(clusterEmbeddings([v(1, 0)], { mode: "auto", distanceThreshold: 0.5 })).toEqual([0]);
  });

  it("groups two clearly separated speaker clusters (auto)", () => {
    // Two tight groups around orthogonal directions.
    const embeddings = [v(1, 0.01), v(0.99, 0), v(0, 1), v(0.01, 0.99)];
    const labels = clusterEmbeddings(embeddings, { mode: "auto", distanceThreshold: 0.5 });
    // First two share a label, last two share a different label.
    expect(labels[0]).toBe(labels[1]);
    expect(labels[2]).toBe(labels[3]);
    expect(labels[0]).not.toBe(labels[2]);
    // Exactly two speakers.
    expect(new Set(labels).size).toBe(2);
  });

  it("labels by first appearance: first cluster is always 0", () => {
    const embeddings = [v(0, 1), v(0.01, 0.99), v(1, 0), v(0.99, 0.01)];
    const labels = clusterEmbeddings(embeddings, { mode: "auto", distanceThreshold: 0.5 });
    expect(labels[0]).toBe(0);
    // The first embedding that doesn't match cluster 0 becomes 1.
    expect(labels[2]).toBe(1);
  });

  it("threshold controls the speaker count: tighter → more clusters", () => {
    const embeddings = [v(1, 0), v(0.7, 0.7), v(0, 1)];
    const loose = clusterEmbeddings(embeddings, { mode: "auto", distanceThreshold: 0.9 });
    const tight = clusterEmbeddings(embeddings, { mode: "auto", distanceThreshold: 0.1 });
    expect(new Set(loose).size).toBeLessThanOrEqual(new Set(tight).size);
    expect(new Set(tight).size).toBe(3);
  });
});

describe("clusterEmbeddings", () => {
  it("fixed-k mode yields exactly k clusters", () => {
    const embeddings = [v(1, 0), v(0.9, 0.1), v(0, 1), v(0.1, 0.9), v(-1, 0)];
    const labels = clusterEmbeddings(embeddings, { mode: "fixed", k: 2 });
    expect(new Set(labels).size).toBe(2);
  });

  it("fixed-k clamps k to [1, n]", () => {
    const embeddings = [v(1, 0), v(0, 1)];
    expect(new Set(clusterEmbeddings(embeddings, { mode: "fixed", k: 99 })).size).toBe(2);
    expect(new Set(clusterEmbeddings(embeddings, { mode: "fixed", k: 0 })).size).toBe(1);
  });

  it("a single speaker collapses to one cluster (auto)", () => {
    const embeddings = [v(1, 0), v(0.99, 0.02), v(0.98, 0.01)];
    const options: ClusterOptions = { mode: "auto", distanceThreshold: 0.3 };
    expect(new Set(clusterEmbeddings(embeddings, options)).size).toBe(1);
  });

  it("minClusterSize absorbs small clusters into the nearest large one (pyannote-style singleton cleanup)", () => {
    // Two large speakers (12 each) plus two outlier segments a tight threshold
    // leaves as their own clusters — the short-interjection failure mode.
    const A = Array.from({ length: 12 }, () => v(1, 0));
    const B = Array.from({ length: 12 }, () => v(0, 1));
    const C = v(1, 0.5); // outlier, nearer A
    const D = v(0.5, 1); // outlier, nearer B
    const embeddings = [...A, C, ...B, D]; // A:0-11, C:12, B:13-24, D:25

    // Without min_cluster_size: C and D survive as spurious singleton speakers.
    const withoutMin = clusterEmbeddings(embeddings, { mode: "auto", distanceThreshold: 0.05 });
    expect(new Set(withoutMin).size).toBeGreaterThan(2);

    // With min_cluster_size=12: the singletons fold into the nearest large
    // cluster by centroid distance → exactly two speakers.
    const withMin = clusterEmbeddings(embeddings, {
      mode: "auto",
      distanceThreshold: 0.05,
      minClusterSize: 12,
    });
    expect(new Set(withMin).size).toBe(2);
    expect(withMin[12]).toBe(withMin[0]); // C absorbed into A
    expect(withMin[25]).toBe(withMin[13]); // D absorbed into B
  });
});

describe("clusterEmbeddings", () => {
  it("minClusterSize is a no-op when no cluster reaches the size (nothing to absorb into)", () => {
    const embeddings = [v(1, 0), v(0, 1), v(-1, 0)];
    const labels = clusterEmbeddings(embeddings, {
      mode: "auto",
      distanceThreshold: 0.05,
      minClusterSize: 12,
    });
    expect(new Set(labels).size).toBe(3); // all small, no large cluster → unchanged
  });

  it("never merges a pair whose distance is undefined (NaN embedding), even when fewer than k clusters would remain", () => {
    // Pinned as today's behaviour for degenerate input: a NaN component makes
    // every distance to that embedding NaN, which is never "closest", so the
    // merge loop stops rather than fold it in. The finite pair still merges.
    // (Under the stated contract, fixed k=1 would give [0, 0, 0].)
    const embeddings = [v(Number.NaN, 1), v(1, 0), v(1, 0)];
    expect(clusterEmbeddings(embeddings, { mode: "fixed", k: 1 })).toEqual([0, 1, 1]);
    expect(clusterEmbeddings(embeddings, { mode: "auto", distanceThreshold: 2 })).toEqual([
      0, 1, 1,
    ]);
  });
});

describe("clusterWithDurationGuard", () => {
  it("only the long segments define speakers; short noisy segments attach to the nearest instead of forming their own", () => {
    // 6 reliable (2 s) segments cleanly split A/B, plus 2 short (100 ms) outliers.
    const A = v(1, 0);
    const B = v(0, 1);
    const embeddings = [A, A, A, B, B, B, v(0.9, 0.1), v(0.1, 0.9)];
    const durationsMs = [2000, 2000, 2000, 2000, 2000, 2000, 100, 100];
    const labels = clusterWithDurationGuard(embeddings, durationsMs, {
      clustering: { mode: "auto", distanceThreshold: 0.5 },
      minReliableDurationMs: 1000,
    });
    // The two short outliers did NOT create a third speaker.
    expect(new Set(labels).size).toBe(2);
    expect(labels[6]).toBe(labels[0]); // short [0.9,0.1] → A's speaker
    expect(labels[7]).toBe(labels[3]); // short [0.1,0.9] → B's speaker
  });

  it("the speaker count comes from the reliable segments only — many short outliers cannot inflate it", () => {
    const long = Array.from({ length: 8 }, (_, i) => (i < 4 ? v(1, 0) : v(0, 1))); // 4×A, 4×B
    // 20 short outliers scattered around — with plain clustering these would explode the count.
    const short = Array.from({ length: 20 }, (_, i) => v(1, 0.3 + i * 0.03));
    const embeddings = [...long, ...short];
    const durationsMs = [...long.map(() => 2000), ...short.map(() => 120)];
    const labels = clusterWithDurationGuard(embeddings, durationsMs, {
      clustering: { mode: "auto", distanceThreshold: 0.5 },
      minReliableDurationMs: 1000,
    });
    expect(new Set(labels).size).toBe(2);
  });

  it("falls back to clustering everything when there are fewer than 2 reliable segments", () => {
    const embeddings = [v(1, 0), v(0, 1)];
    const durationsMs = [100, 100]; // both too short → no reliable set → fallback
    const labels = clusterWithDurationGuard(embeddings, durationsMs, {
      clustering: { mode: "auto", distanceThreshold: 0.5 },
      minReliableDurationMs: 1000,
    });
    expect(new Set(labels).size).toBe(2); // fallback clusters both (orthogonal → 2 speakers)
  });
});

describe("clusterWithDurationGuard", () => {
  it("fallback honours a user-stated speaker count as plain agglomerative-to-k, and ignores a count below 1", () => {
    // Nothing is reliable (100 ms < 1000 ms). A twice, then B and C, which are
    // 0.4 apart while A is a full 1.0 from both: fixed k merges the closest pair first.
    const embeddings = [v(1, 0, 0), v(1, 0, 0), v(0, 1, 0), v(0, 0.6, 0.8)];
    const durationsMs = [100, 100, 100, 100];
    const guard = (knownSpeakerCount: number) =>
      clusterWithDurationGuard(embeddings, durationsMs, {
        clustering: { mode: "auto", distanceThreshold: 0.3 },
        minReliableDurationMs: 1000,
        knownSpeakerCount,
      });
    expect(guard(2)).toEqual([0, 0, 1, 1]);
    expect(guard(1)).toEqual([0, 0, 0, 0]);
    expect(guard(0)).toEqual([0, 0, 1, 2]); // 0 is "not stated": the auto threshold cut applies
  });

  it("returns [] for empty input", () => {
    expect(
      clusterWithDurationGuard([], [], {
        clustering: { mode: "auto", distanceThreshold: 0.5 },
        minReliableDurationMs: 1000,
      }),
    ).toEqual([]);
  });
});

describe("clusterWithDurationGuard", () => {
  /**
   * Regression lock for hardware test 01: a real 2-speaker interview came
   * out as ONE speaker. Cause was the pyannote
   * `min_cluster_size: 12` the production config used to pass here — the guard
   * clusters only the RELIABLE subset (a few dozen segments), so a speaker who
   * holds the floor less (interviewer, 8 reliable turns) fell under the absolute
   * floor and was absorbed into the dominant one. This exercises the PRODUCTION
   * defaults (`runDiarization`'s threshold + `diarize`'s reliability gate) on
   * exactly that lopsided population.
   */
  it("keeps a minority speaker with few reliable segments (production defaults, no min_cluster_size)", () => {
    // Two clearly separated directions: 15 turns for the dominant speaker, 8 for the other.
    const dominant = Array.from({ length: 15 }, (_, i) => v(1, 0.02 * (i % 3)));
    const minority = Array.from({ length: 8 }, (_, i) => v(0.02 * (i % 3), 1));
    const embeddings = [...dominant, ...minority];
    const durationsMs = embeddings.map(() => 3000); // all reliable
    const labels = clusterWithDurationGuard(embeddings, durationsMs, {
      clustering: { mode: "auto", distanceThreshold: DEFAULT_CLUSTER_THRESHOLD },
      minReliableDurationMs: DEFAULT_MIN_RELIABLE_DURATION_MS,
    });
    expect(new Set(labels).size).toBe(2);

    // And this is what used to happen — kept as the explicit contrast, so the
    // reason the knob is off in production stays visible.
    const collapsed = clusterWithDurationGuard(embeddings, durationsMs, {
      clustering: {
        mode: "auto",
        distanceThreshold: DEFAULT_CLUSTER_THRESHOLD,
        minClusterSize: 12,
      },
      minReliableDurationMs: DEFAULT_MIN_RELIABLE_DURATION_MS,
    });
    expect(new Set(collapsed).size).toBe(1);
  });
});

describe("clusterWithDurationGuard: onDiagnostics", () => {
  // Two voices the share floor then collapses into one — the exact shape
  // hardware round 3 produced, so the diagnostics are asserted against a case
  // whose answer we know.
  const loud = Array.from({ length: 10 }, (_, i) => v(1, 0.02 * (i % 3), 0));
  const quiet = Array.from({ length: 2 }, (_, i) => v(0.02 * (i % 3), 1, 0));
  const embeddings = [...loud, ...quiet];
  const durationsMs = [...loud.map(() => 30000), ...quiet.map(() => 8000)];

  const run = (minSpeakerShare?: number) => {
    let info: ClusterDiagnostics | undefined;
    clusterWithDurationGuard(embeddings, durationsMs, {
      clustering: { mode: "auto", distanceThreshold: DEFAULT_CLUSTER_THRESHOLD },
      minReliableDurationMs: DEFAULT_MIN_RELIABLE_DURATION_MS,
      minSpeakerShare,
      onDiagnostics: (i) => (info = i),
    });
    return info!;
  };

  it("reports the population and both sides of the share floor", () => {
    const info = run(DEFAULT_MIN_SPEAKER_SHARE);
    expect(info.segments).toBe(12);
    expect(info.reliable).toBe(12);
    // Before the floor: two clusters. After: one — the fold is visible, which is
    // the whole point (a collapsed count no longer looks like a phase-1 failure).
    expect(info.phase1DurationsMs).toEqual([300000, 16000]);
    expect(info.keptDurationsMs).toEqual([316000]);
  });

  it("is never called when no observer is passed, and never changes the result", () => {
    const withObserver = clusterWithDurationGuard(embeddings, durationsMs, {
      clustering: { mode: "auto", distanceThreshold: DEFAULT_CLUSTER_THRESHOLD },
      minReliableDurationMs: DEFAULT_MIN_RELIABLE_DURATION_MS,
      onDiagnostics: () => {},
    });
    const without = clusterWithDurationGuard(embeddings, durationsMs, {
      clustering: { mode: "auto", distanceThreshold: DEFAULT_CLUSTER_THRESHOLD },
      minReliableDurationMs: DEFAULT_MIN_RELIABLE_DURATION_MS,
    });
    expect(withObserver).toEqual(without);
  });
});
