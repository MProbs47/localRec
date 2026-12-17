import { describe, expect, it } from "vitest";
import {
  clusterEmbeddings,
  clusterWithDurationGuard,
  type DurationGuardedClusterOptions,
} from "./clustering";
import { v } from "./clustering.harness";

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
 * KTD14/R21: the distance matrix is one flat `Float32Array` and merged distances come
 * from the exact Lance-Williams update. Both are COST changes — the labels must not move;
 * the table below was captured from the implementation that preceded the change.
 */
describe("clusterEmbeddings: bounded cost at long-recording scale", () => {
  it.each(cases)("reproduces the pre-change labels: %s", (_name, expected, run) => {
    expect(run()).toEqual(expected);
  });

  /**
   * The Lance-Williams update, checked by hand on unit vectors at 0°, 10°, 70°, 80°: the
   * distance between the two merged tight pairs must equal the plain average over all four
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
 * Review finding on U10: the hand-computed test above merges two size-1 pairs, so the
 * Lance-Williams size weighting (`nᵢ`, `nⱼ`) cancels and a mis-weighted update (swapped
 * `nᵢ`/`nⱼ`, or a plain `(d1+d2)/2`) still passed. This pins the case it cannot reach:
 * `nᵢ ≠ nⱼ`. Points at 0°, 5°, 20°, 90° merge in a hand-traceable order; the last merge
 * ({0°,5°,20°}, size 3, with 90°) uses nᵢ=2, nⱼ=1 and must equal the plain mean of the
 * three distances to 90° — an unweighted mean lands ≈0.0497 away.
 */
describe("clusterEmbeddings: bounded cost at long-recording scale", () => {
  it("pins the Lance-Williams size weighting for a merge between clusters of UNEQUAL size", () => {
    const deg = (d: number) =>
      new Float32Array([Math.cos((d * Math.PI) / 180), Math.sin((d * Math.PI) / 180)]);
    const dist = (a: number, b: number) => 1 - Math.cos(((b - a) * Math.PI) / 180);
    const embeddings = [deg(0), deg(5), deg(20), deg(90)];

    // Merge 1 (n=1 vs n=1, weighting inert): {0°,5°} sits far closer than anything else.
    expect(dist(0, 5)).toBeLessThan(dist(5, 20));
    // Merge 2 (n=2 vs n=1): {0°,5°,20°} forms before 90° enters the picture.
    const distClusterTo20 = (dist(0, 20) + dist(5, 20)) / 2;
    expect(distClusterTo20).toBeLessThan(dist(20, 90));

    // Merge 3, the one under test: size 3 meets 90° (size 1); the weighting enters only here.
    const distClusterTo90 = (dist(0, 90) + dist(5, 90)) / 2;
    const expected = (2 * distClusterTo90 + 1 * dist(20, 90)) / 3; // Lance-Williams, nᵢ=2, nⱼ=1
    expect(expected).toBeCloseTo(0.857, 3);
    // Exactness: must equal the plain mean of all three distances to 90°.
    expect(expected).toBeCloseTo((dist(0, 90) + dist(5, 90) + dist(20, 90)) / 3, 10);

    // A mis-weighted (unweighted) mean must be distinguishable from `expected`.
    const unweightedMean = (distClusterTo90 + dist(20, 90)) / 2;
    expect(Math.abs(expected - unweightedMean)).toBeGreaterThan(0.01);

    // No accessor exposes the intermediate distance, so pin it via the threshold
    // at which {0°,5°,20°} and 90° do and do not merge.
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
