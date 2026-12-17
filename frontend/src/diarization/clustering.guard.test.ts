import { describe, expect, it } from "vitest";
import { type ClusterDiagnostics, clusterEmbeddings, clusterWithDurationGuard } from "./clustering";
import { v } from "./clustering.harness";
import {
  DEFAULT_CLUSTER_THRESHOLD,
  DEFAULT_MIN_RELIABLE_DURATION_MS,
  DEFAULT_MIN_SPEAKER_SHARE,
} from "./diarize";

/**
 * The RELATIVE floor that replaces pyannote's absolute `min_cluster_size` —
 * hardware test 01's second run found 3 speakers for 2 people (the opposite
 * failure of the collapse above). See `DEFAULT_MIN_SPEAKER_SHARE`.
 */
describe("clusterWithDurationGuard: minSpeakerShare", () => {
  // Three directions, but the third holds only ~4 % of the speech time.
  const dominant = Array.from({ length: 10 }, (_, i) => v(1, 0.02 * (i % 3), 0));
  const second = Array.from({ length: 6 }, (_, i) => v(0.02 * (i % 3), 1, 0));
  const artifact = [v(0, 0.05, 1)];
  const embeddings = [...dominant, ...second, ...artifact];
  const durationsMs = [...dominant.map(() => 6000), ...second.map(() => 5000), 2000];

  it("folds a speaker holding less than the share into its nearest neighbour", () => {
    const labels = clusterWithDurationGuard(embeddings, durationsMs, {
      clustering: { mode: "auto", distanceThreshold: DEFAULT_CLUSTER_THRESHOLD },
      minReliableDurationMs: DEFAULT_MIN_RELIABLE_DURATION_MS,
      minSpeakerShare: DEFAULT_MIN_SPEAKER_SHARE,
    });
    expect(new Set(labels).size).toBe(2); // the 2 real voices; the artifact joins one
  });

  it("keeps a real minority speaker that clears the share", () => {
    // Same shapes, but the third voice now holds ~25 % of the speech.
    const realThird = Array.from({ length: 5 }, (_, i) => v(0, 0.02 * (i % 3), 1));
    const labels = clusterWithDurationGuard(
      [...dominant, ...second, ...realThird],
      [...dominant.map(() => 6000), ...second.map(() => 5000), ...realThird.map(() => 6000)],
      {
        clustering: { mode: "auto", distanceThreshold: DEFAULT_CLUSTER_THRESHOLD },
        minReliableDurationMs: DEFAULT_MIN_RELIABLE_DURATION_MS,
        minSpeakerShare: DEFAULT_MIN_SPEAKER_SHARE,
      },
    );
    expect(new Set(labels).size).toBe(3);
  });

  it("never collapses everything when no cluster clears the share (all equally quiet)", () => {
    const labels = clusterWithDurationGuard(embeddings, durationsMs, {
      clustering: { mode: "auto", distanceThreshold: DEFAULT_CLUSTER_THRESHOLD },
      minReliableDurationMs: DEFAULT_MIN_RELIABLE_DURATION_MS,
      minSpeakerShare: 0.99, // nothing can clear this
    });
    expect(new Set(labels).size).toBe(3); // unchanged rather than arbitrarily merged
  });

  it("is a no-op when omitted (opt-in)", () => {
    const labels = clusterWithDurationGuard(embeddings, durationsMs, {
      clustering: { mode: "auto", distanceThreshold: DEFAULT_CLUSTER_THRESHOLD },
      minReliableDurationMs: DEFAULT_MIN_RELIABLE_DURATION_MS,
    });
    expect(new Set(labels).size).toBe(3);
  });
});

describe("clusterWithDurationGuard: minSpeakerShare edge cases", () => {
  it("folds a quiet speaker into its nearest surviving cluster, not just the first one", () => {
    // Q sits 0.4 from A and a full 1.0 from B, and holds ~2 % of the speech.
    const A = v(1, 0, 0);
    const B = v(0, 1, 0);
    const Q = v(0.6, 0, 0.8);
    const labels = clusterWithDurationGuard(
      [A, A, A, A, B, B, B, B, Q],
      [10000, 10000, 10000, 10000, 10000, 10000, 10000, 10000, 2000],
      {
        clustering: { mode: "auto", distanceThreshold: 0.3 },
        minReliableDurationMs: 1000,
        minSpeakerShare: 0.1,
      },
    );
    expect(labels).toEqual([0, 0, 0, 0, 1, 1, 1, 1, 0]);
  });

  it("keeps every cluster when the reliable segments carry no speech time at all", () => {
    // minReliableDurationMs 0 lets zero-length segments define speakers; the
    // share of a zero total is undefined, so nothing may be folded.
    const A = v(1, 0);
    const B = v(0, 1);
    let info: ClusterDiagnostics | undefined;
    const labels = clusterWithDurationGuard([A, A, B, B], [0, 0, 0, 0], {
      clustering: { mode: "auto", distanceThreshold: 0.5 },
      minReliableDurationMs: 0,
      minSpeakerShare: 0.1,
      onDiagnostics: (i) => (info = i),
    });
    expect(labels).toEqual([0, 0, 1, 1]);
    expect(info?.phase1DurationsMs).toEqual([0, 0]);
    expect(info?.keptDurationsMs).toEqual([0, 0]);
  });
});

const guard = (
  embeddings: Float32Array[],
  durationsMs: number[],
  knownSpeakerCount: number | undefined,
  distanceThreshold = DEFAULT_CLUSTER_THRESHOLD,
) =>
  clusterWithDurationGuard(embeddings, durationsMs, {
    clustering: { mode: "auto", distanceThreshold },
    minReliableDurationMs: DEFAULT_MIN_RELIABLE_DURATION_MS,
    minSpeakerShare: DEFAULT_MIN_SPEAKER_SHARE,
    knownSpeakerCount,
  });

describe("clusterWithDurationGuard: knownSpeakerCount", () => {
  it("overrides the share floor: a quiet real speaker survives when the user said 2", () => {
    // Hardware round 4's shape: second voice holds ~7 % — the floor alone folds it.
    const loud = Array.from({ length: 10 }, (_, i) => v(1, 0.02 * (i % 3), 0));
    const quiet = Array.from({ length: 2 }, (_, i) => v(0.02 * (i % 3), 1, 0));
    const embeddings = [...loud, ...quiet];
    const durationsMs = [...loud.map(() => 30000), ...quiet.map(() => 8000)];
    expect(new Set(guard(embeddings, durationsMs, undefined)).size).toBe(1); // floor folds (round 4)
    expect(new Set(guard(embeddings, durationsMs, 2)).size).toBe(2); // user knows better
  });

  it("folds by speech time, not merge distance: k=2 keeps the two voices and folds the artifact (the fixed-k trap)", () => {
    // Two real voices closer to EACH OTHER (orthogonal, d=1) than either is to
    // a far-off artifact cluster (opposite-ish hemisphere, d≈1.5+). Plain
    // agglomerative-to-k merges the closest pair first — the two voices — and
    // would return [both-voices, artifact] as the "2 speakers".
    const voiceA = Array.from({ length: 6 }, (_, i) => v(1, 0.02 * (i % 2), 0));
    const voiceB = Array.from({ length: 5 }, (_, i) => v(0.02 * (i % 2), 1, 0));
    const artifact = Array.from({ length: 2 }, () => v(-0.6, -1, 0));
    const embeddings = [...voiceA, ...voiceB, ...artifact];
    const durationsMs = [
      ...voiceA.map(() => 20000),
      ...voiceB.map(() => 15000),
      ...artifact.map(() => 2000),
    ];

    const trap = clusterEmbeddings(embeddings, { mode: "fixed", k: 2 });
    expect(trap[0]).toBe(trap[voiceA.length]); // the trap is real: fixed-k merges A+B

    const labels = guard(embeddings, durationsMs, 2, 0.45); // threshold separates A/B/artifact
    expect(new Set(labels).size).toBe(2);
    expect(labels[0]).not.toBe(labels[voiceA.length]); // A and B stay apart
    expect(labels[voiceA.length + voiceB.length]).toBe(labels[0]); // artifact folded into its nearest voice (A)
  });
});

describe("clusterWithDurationGuard: knownSpeakerCount", () => {
  it("re-cuts at lower thresholds when the default cut under-counts (round 5: merge cliff)", () => {
    // Two voices whose average distance sits just UNDER the threshold — the
    // auto cut merges them, but the user said 2 and a lower cut separates them.
    const voiceA = Array.from({ length: 6 }, (_, i) => v(1, 0.28 + 0.01 * (i % 2), 0));
    const voiceB = Array.from({ length: 6 }, (_, i) => v(0.28 + 0.01 * (i % 2), 1, 0));
    const embeddings = [...voiceA, ...voiceB];
    const durationsMs = embeddings.map(() => 10000);
    expect(new Set(guard(embeddings, durationsMs, undefined, 0.5)).size).toBe(1); // auto merges
    expect(new Set(guard(embeddings, durationsMs, 2, 0.5)).size).toBe(2); // re-cut finds them
  });

  it("never fabricates: identical voices stay one speaker even when the user says 3", () => {
    const embeddings = Array.from({ length: 8 }, () => v(1, 0.1, 0));
    const durationsMs = embeddings.map(() => 10000);
    expect(new Set(guard(embeddings, durationsMs, 3)).size).toBe(1);
  });
});

/**
 * R10: a segment shorter than one Fbank frame produces an all-zero embedding
 * (`features.ts:199` → `embedding.ts:104-109`), which is equidistant (1) from
 * every centroid. The nearest-centroid loop's strict `<` used to hand all of
 * them to centroid 0 — an arbitrary speaker presented as a determination. They
 * inherit their temporal neighbour's speaker instead.
 */
describe("clusterWithDurationGuard: segments with no embedding signal (R10)", () => {
  const A = v(1, 0);
  const B = v(0, 1);
  const zero = v(0, 0);

  const guard = (embeddings: Float32Array[], durationsMs: number[]) =>
    clusterWithDurationGuard(embeddings, durationsMs, {
      clustering: { mode: "auto", distanceThreshold: 0.5 },
      minReliableDurationMs: 1000,
    });

  it("does not hand a zero embedding to speaker 0 by tie-break", () => {
    // A speaks first (→ label 0), then B; the fragment sits inside B's stretch.
    const labels = guard([A, A, A, B, B, B, zero], [2000, 2000, 2000, 2000, 2000, 2000, 20]);
    expect(labels[0]).toBe(0); // A is speaker 0 — so 0 is what the tie-break used to produce
    expect(labels[6]).not.toBe(labels[0]);
  });

  it("inherits the speaker of the temporally nearest segment that has signal", () => {
    const trailing = guard([A, A, A, B, B, B, zero], [2000, 2000, 2000, 2000, 2000, 2000, 20]);
    expect(trailing[6]).toBe(trailing[5]);

    const leading = guard([zero, A, A, A, B, B, B], [20, 2000, 2000, 2000, 2000, 2000, 2000]);
    expect(leading[0]).toBe(leading[1]);

    // Exactly between two labelled neighbours: the earlier one wins, so the
    // outcome is deterministic rather than dependent on scan direction.
    const between = guard([A, A, A, zero, B, B, B], [2000, 2000, 2000, 20, 2000, 2000, 2000]);
    expect(between[3]).toBe(between[2]);
  });

  it("several zero embeddings do not collapse into one speaker", () => {
    const labels = guard(
      [A, A, A, zero, B, B, B, zero],
      [2000, 2000, 2000, 20, 2000, 2000, 2000, 20],
    );
    expect(new Set(labels).size).toBe(2);
    expect(labels[3]).toBe(labels[2]); // inherits A
    expect(labels[7]).toBe(labels[6]); // inherits B
    expect(labels[3]).not.toBe(labels[7]);
  });

  it("a run without a single zero embedding is labelled exactly as before", () => {
    // Characterization lock: the fixture from the duration-guard suite above,
    // with the labels the pre-change implementation produced.
    const labels = guard(
      [A, A, A, B, B, B, v(0.9, 0.1), v(0.1, 0.9)],
      [2000, 2000, 2000, 2000, 2000, 2000, 100, 100],
    );
    expect(labels).toEqual([0, 0, 0, 1, 1, 1, 0, 1]);
  });

  it("falls back to one speaker when nothing anywhere carries signal", () => {
    const labels = guard([zero, zero, zero], [20, 20, 20]);
    expect(labels).toEqual([0, 0, 0]);
  });
});
