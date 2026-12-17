import { describe, expect, it } from "vitest";
import {
  type ClusterDiagnostics,
  type ClusterOptions,
  clusterEmbeddings,
  clusterWithDurationGuard,
  cosineDistance,
  type DurationGuardedClusterOptions,
} from "./clustering";
import {
  DEFAULT_CLUSTER_THRESHOLD,
  DEFAULT_MIN_RELIABLE_DURATION_MS,
  DEFAULT_MIN_SPEAKER_SHARE,
} from "./diarize";

const v = (...xs: number[]) => new Float32Array(xs);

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
/** Deterministic generator, so the fixture is reproducible rather than random. */
const lcg = (seed: number) => {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
};

/** `count` embeddings leaning on `axis`, with enough noise that the groups genuinely overlap. */
const spread = (count: number, dims: number, axis: number, seed: number) => {
  const rnd = lcg(seed);
  return Array.from({ length: count }, () => {
    const e = new Float32Array(dims);
    for (let d = 0; d < dims; d++) e[d] = rnd() * 0.75;
    e[axis] = 1 + rnd() * 0.35;
    return e;
  });
};

const twoTight = [v(1, 0.01), v(0.99, 0), v(0, 1), v(0.01, 0.99)];
const chain = [v(1, 0), v(0.7, 0.7), v(0, 1)];
const small = [v(1, 0, 0), v(0.99, 0.01, 0), v(0.98, 0, 0.01), v(0, 1, 0), v(0, 0, 1)];
const messy = [
  ...spread(9, 4, 0, 1),
  ...spread(7, 4, 1, 2),
  ...spread(5, 4, 2, 3),
  ...spread(3, 4, 3, 4),
];
const messyDurations = messy.map((_, i) => (i % 4 === 0 ? 400 : 2500));

const guardMessy = (options: Partial<DurationGuardedClusterOptions>) =>
  clusterWithDurationGuard(messy, messyDurations, {
    clustering: { mode: "auto", distanceThreshold: 0.35 },
    minReliableDurationMs: 1500,
    ...options,
  });

const cases: [string, number[], () => number[]][] = [
  [
    "two tight groups, auto",
    [0, 0, 1, 1],
    () => clusterEmbeddings(twoTight, { mode: "auto", distanceThreshold: 0.5 }),
  ],
  [
    "two tight groups, k=1",
    [0, 0, 0, 0],
    () => clusterEmbeddings(twoTight, { mode: "fixed", k: 1 }),
  ],
  [
    "two tight groups, k=3",
    [0, 0, 1, 2],
    () => clusterEmbeddings(twoTight, { mode: "fixed", k: 3 }),
  ],
  [
    "chain, loose threshold",
    [0, 0, 0],
    () => clusterEmbeddings(chain, { mode: "auto", distanceThreshold: 0.9 }),
  ],
  [
    "chain, tight threshold",
    [0, 1, 2],
    () => clusterEmbeddings(chain, { mode: "auto", distanceThreshold: 0.2 }),
  ],
  [
    "minClusterSize absorption",
    [0, 0, 0, 0, 0],
    () => clusterEmbeddings(small, { mode: "auto", distanceThreshold: 0.5, minClusterSize: 2 }),
  ],
  [
    "minClusterSize off",
    [0, 0, 0, 1, 2],
    () => clusterEmbeddings(small, { mode: "auto", distanceThreshold: 0.5 }),
  ],
  // The overlapping population, cut at every depth from "barely merged" to
  // "everything is one speaker" — this is where merge order actually decides.
  [
    "messy, threshold 0.08",
    [0, 1, 0, 1, 2, 1, 0, 0, 1, 3, 3, 3, 3, 4, 5, 3, 6, 7, 6, 7, 7, 8, 8, 8],
    () => clusterEmbeddings(messy, { mode: "auto", distanceThreshold: 0.08 }),
  ],
  [
    "messy, threshold 0.12",
    [0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 3, 3, 3],
    () => clusterEmbeddings(messy, { mode: "auto", distanceThreshold: 0.12 }),
  ],
  [
    "messy, threshold 0.35",
    [0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 3, 3, 3],
    () => clusterEmbeddings(messy, { mode: "auto", distanceThreshold: 0.35 }),
  ],
  [
    "messy, threshold 0.6 (all one)",
    new Array(24).fill(0),
    () => clusterEmbeddings(messy, { mode: "auto", distanceThreshold: 0.6 }),
  ],
  [
    "messy, k=2",
    [0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0],
    () => clusterEmbeddings(messy, { mode: "fixed", k: 2 }),
  ],
  [
    "messy, k=3",
    [0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 0, 0, 0],
    () => clusterEmbeddings(messy, { mode: "fixed", k: 3 }),
  ],
  [
    "messy, k=5",
    [0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 2, 3, 2, 3, 3, 4, 4, 4],
    () => clusterEmbeddings(messy, { mode: "fixed", k: 5 }),
  ],
  [
    "messy, k=8",
    [0, 1, 0, 1, 2, 1, 0, 0, 1, 3, 3, 3, 3, 3, 4, 3, 5, 6, 5, 6, 6, 7, 7, 7],
    () => clusterEmbeddings(messy, { mode: "fixed", k: 8 }),
  ],
  [
    "messy, k=12",
    [0, 1, 0, 2, 3, 1, 0, 0, 2, 4, 4, 4, 4, 5, 6, 4, 7, 8, 7, 9, 9, 10, 11, 11],
    () => clusterEmbeddings(messy, { mode: "fixed", k: 12 }),
  ],
  [
    "messy, k=18",
    [0, 1, 0, 2, 3, 1, 4, 0, 2, 5, 6, 7, 8, 9, 10, 5, 11, 12, 11, 13, 14, 15, 16, 17],
    () => clusterEmbeddings(messy, { mode: "fixed", k: 18 }),
  ],
  [
    "messy, minClusterSize 6",
    [0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0],
    () => clusterEmbeddings(messy, { mode: "auto", distanceThreshold: 0.35, minClusterSize: 6 }),
  ],
  // The second clustering path (`clusterWithDurationGuard`'s reliable subset)
  // runs on the same primitive, so it is locked here too.
  [
    "guarded, defaults",
    [0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 3, 3, 3],
    () => guardMessy({}),
  ],
  [
    "guarded, share floor",
    [0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 3, 3, 3],
    () => guardMessy({ minSpeakerShare: 0.1 }),
  ],
  [
    "guarded, known count 2",
    [0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0],
    () => guardMessy({ knownSpeakerCount: 2 }),
  ],
  [
    "guarded, known count 5",
    [0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 3, 3, 3],
    () => guardMessy({ knownSpeakerCount: 5 }),
  ],
];

/**
 * KTD14/R21: the distance matrix is one flat `Float32Array` and merged
 * distances come from the exact Lance-Williams update instead of a rescan of
 * both clusters' members. Both are COST changes — the labels must not move.
 * This block is the contract that says so: the table below was captured from
 * the implementation that preceded the change, across cuts deep enough that the
 * merge ORDER (and its strict-`<` tie-break) decides the outcome.
 */
describe("clusterEmbeddings: bounded cost at long-recording scale", () => {
  it.each(cases)("reproduces the pre-change labels: %s", (_name, expected, run) => {
    expect(run()).toEqual(expected);
  });

  /**
   * The Lance-Williams update, checked against distances computed by hand.
   * Four unit vectors at 0°, 10°, 70° and 80°, so every cosine distance is
   * `1 - cos(angle between)`. The two tight pairs merge first, and the distance
   * between the two merged clusters must equal the plain average over all four
   * cross pairs — that equality IS the exactness claim.
   */
  it("merges by the exact average-linkage distance, not an approximation", () => {
    const deg = (d: number) =>
      new Float32Array([Math.cos((d * Math.PI) / 180), Math.sin((d * Math.PI) / 180)]);
    const embeddings = [deg(0), deg(10), deg(70), deg(80)];
    const dist = (a: number, b: number) => 1 - Math.cos(((b - a) * Math.PI) / 180);

    // The two pairs each sit 10° apart — much closer than anything across.
    expect(dist(0, 10)).toBeLessThan(dist(10, 70));
    // Plain average linkage between {0°,10°} and {70°,80°}: the mean of all 4 cross distances.
    const expected = (dist(0, 70) + dist(0, 80) + dist(10, 70) + dist(10, 80)) / 4;
    expect(expected).toBeCloseTo(0.6606, 4);

    // k=2 gives the two tight pairs.
    expect(clusterEmbeddings(embeddings, { mode: "fixed", k: 2 })).toEqual([0, 0, 1, 1]);
    // And the threshold at which they would merge is exactly that average: just
    // below it they stay apart, just above it they become one.
    expect(
      new Set(clusterEmbeddings(embeddings, { mode: "auto", distanceThreshold: expected - 0.001 }))
        .size,
    ).toBe(2);
    expect(
      new Set(clusterEmbeddings(embeddings, { mode: "auto", distanceThreshold: expected + 0.001 }))
        .size,
    ).toBe(1);
  });
});

/**
 * Code review finding on U10: the hand-computed test above uses two pairs,
 * so at its decisive merge BOTH clusters being merged have size 1 — the
 * Lance-Williams size weighting (`nᵢ`, `nⱼ`) cancels out and cannot affect
 * the result. A reviewer confirmed this empirically: mutating the weighting
 * (swapping `nᵢ`/`nⱼ`, or dropping it for a plain `(d1+d2)/2`) left every
 * fixture in this file — including that test — passing. This pins the
 * weighting for the case that test structurally cannot reach: `nᵢ ≠ nⱼ`.
 *
 * Four points at 0°, 5°, 20°, 90° merge in a strict, hand-traceable
 * sequence: {0°,5°} first (0.0038 apart — both singletons, so this step
 * alone still can't detect a broken weighting), then {0°,5°}∪20° (0.0472 —
 * now a size-2 cluster merging with a size-1 singleton), leaving a size-3
 * cluster to merge with 90° last. That final distance is the Lance-Williams
 * update with nᵢ=2, nⱼ=1:
 *   d({0°,5°,20°}, 90°) = (2·d({0°,5°}, 90°) + 1·d(20°, 90°)) / 3
 * which — because average linkage is exact regardless of merge order — must
 * equal the plain mean of the three individual distances to 90°. A version
 * that drops the size weighting (plain mean of the two SUB-cluster
 * distances, `(d1+d2)/2`) lands ≈0.0497 away — far outside float32 noise —
 * which is exactly the arithmetic bias the review introduced.
 */
describe("clusterEmbeddings: bounded cost at long-recording scale", () => {
  it("pins the Lance-Williams size weighting for a merge between clusters of UNEQUAL size", () => {
    const deg = (d: number) =>
      new Float32Array([Math.cos((d * Math.PI) / 180), Math.sin((d * Math.PI) / 180)]);
    const dist = (a: number, b: number) => 1 - Math.cos(((b - a) * Math.PI) / 180);
    const embeddings = [deg(0), deg(5), deg(20), deg(90)];

    // Merge 1 (n=1 vs n=1, weighting inert): {0°,5°} is far closer to each
    // other than to anything else.
    expect(dist(0, 5)).toBeLessThan(dist(5, 20));
    // Merge 2 (n=2 vs n=1): {0°,5°}'s Lance-Williams distance to 20° is still
    // the plain mean of dist(0,20) and dist(5,20) (the CONTRIBUTING clusters
    // there are both n=1), and it beats every distance involving 90°, so
    // {0°,5°,20°} forms next, before 90° enters the picture.
    const distClusterTo20 = (dist(0, 20) + dist(5, 20)) / 2;
    expect(distClusterTo20).toBeLessThan(dist(20, 90));

    // Merge 3 — the one under test: {0°,5°,20°} (size 3, built from a size-2
    // and a size-1 cluster) meets 90° (size 1). {0°,5°}'s own distance to 90°
    // is unambiguous (n=1/n=1); the size weighting only enters HERE.
    const distClusterTo90 = (dist(0, 90) + dist(5, 90)) / 2;
    const expected = (2 * distClusterTo90 + 1 * dist(20, 90)) / 3; // Lance-Williams, nᵢ=2, nⱼ=1
    expect(expected).toBeCloseTo(0.857, 3);
    // Exactness check (mirrors the test above): must equal the plain mean of
    // all three individual distances to 90° — the reason Lance-Williams is
    // used at all rather than an approximation.
    expect(expected).toBeCloseTo((dist(0, 90) + dist(5, 90) + dist(20, 90)) / 3, 10);

    // What a mis-weighted implementation would produce instead: the plain,
    // unweighted mean of the two SUB-cluster distances, blind to one side
    // holding 2 points and the other 1. Safely distinguishable from `expected`.
    const unweightedMean = (distClusterTo90 + dist(20, 90)) / 2;
    expect(Math.abs(expected - unweightedMean)).toBeGreaterThan(0.01);

    // No accessor exposes the intermediate distance, so — exactly like the
    // test above — pin it via the threshold at which {0°,5°,20°} and 90° do
    // and do not merge.
    expect(
      new Set(clusterEmbeddings(embeddings, { mode: "auto", distanceThreshold: expected - 0.001 }))
        .size,
    ).toBe(2);
    expect(
      new Set(clusterEmbeddings(embeddings, { mode: "auto", distanceThreshold: expected + 0.001 }))
        .size,
    ).toBe(1);
  });
});

describe("clusterEmbeddings: bounded cost at long-recording scale", () => {
  /**
   * The shape claim behind R21's memory budget: one allocation for the whole
   * matrix, not one per row. Asserted structurally — a wall-clock figure would
   * only measure the machine that happened to run the suite.
   */
  it("allocates the distance matrix once, as a single n² buffer", () => {
    const n = 1200;
    const embeddings = [...spread(n / 2, 8, 0, 11), ...spread(n / 2, 8, 1, 12)];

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
      clusterEmbeddings(embeddings, { mode: "auto", distanceThreshold: 0.35 });
    } finally {
      globalThis.Float32Array = RealFloat32Array;
    }

    // Exactly one buffer as large as the population — and it is the full n × n
    // matrix. A per-row matrix would show ~n allocations of length n instead.
    const large = allocated.filter((length) => length >= n);
    expect(large).toEqual([n * n]);
  });

  it("still handles the degenerate populations", () => {
    expect(clusterEmbeddings([], { mode: "auto", distanceThreshold: 0.5 })).toEqual([]);
    expect(clusterEmbeddings([v(1, 0)], { mode: "auto", distanceThreshold: 0.5 })).toEqual([0]);
    // Two identical embeddings: distance 0, so they merge at any threshold.
    expect(
      clusterEmbeddings([v(1, 0), v(1, 0)], { mode: "auto", distanceThreshold: 0.0001 }),
    ).toEqual([0, 0]);
    expect(clusterEmbeddings([v(1, 0), v(1, 0)], { mode: "fixed", k: 2 })).toEqual([0, 1]);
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
