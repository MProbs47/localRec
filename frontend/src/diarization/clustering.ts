/**
 * Cosine-distance average-linkage clustering, the pure core of speaker
 * grouping (SD-1, ADR-0006). Θ(n³) in time and n²×4 B in memory (ceiling about
 * 11 000 segments); a nearest-neighbour-chain algorithm is deliberately not
 * built. `auto` merges until the threshold, `fixed` until `k` remain. Labels
 * are 0-based by first appearance, independent of merge order.
 */

import { findClosestPair, initialLinkageState, mergeClusters, remainingClusters } from "./linkage";

export type ClusterOptions =
  | {
      mode: "auto";
      distanceThreshold: number;
      /** pyannote's `min_cluster_size`: smaller clusters are absorbed into the nearest LARGE one. Omit/≤1 to disable. */
      minClusterSize?: number;
    }
  | { mode: "fixed"; k: number };

/** `1 - cosineSimilarity`, in [0, 2]. A zero-norm vector is distance 1, never a NaN that would poison the linkage. */
export function cosineDistance(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 1;
  const similarity = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  // Clamp: floating-point error can push a self-similarity slightly past 1.
  return 1 - Math.max(-1, Math.min(1, similarity));
}

function centroidOf(members: readonly number[], embeddings: readonly Float32Array[]): Float32Array {
  const dim = embeddings[0]?.length ?? 0;
  const c = new Float32Array(dim); // cosine distance normalizes internally, so no L2 step
  for (const idx of members) {
    const e = embeddings[idx];
    for (let d = 0; d < dim; d++) c[d] += e[d];
  }
  if (members.length > 0) for (let d = 0; d < dim; d++) c[d] /= members.length;
  return c;
}

function nearestCentroid(vec: Float32Array, centroids: readonly Float32Array[]): number {
  let best = 0;
  let bestDist = Infinity;
  for (let k = 0; k < centroids.length; k++) {
    const d = cosineDistance(vec, centroids[k]);
    if (d < bestDist) {
      bestDist = d;
      best = k;
    }
  }
  return best;
}

/** One pass against the original large centroids (pyannote's `argmin(cdist(small, large))`); no large cluster → unchanged. */
function absorbSmallClusters(
  clusters: number[][],
  embeddings: readonly Float32Array[],
  minSize: number,
): number[][] {
  const large = clusters.filter((c) => c.length >= minSize);
  const small = clusters.filter((c) => c.length < minSize);
  if (large.length === 0 || small.length === 0) return clusters;

  const largeCentroids = large.map((c) => centroidOf(c, embeddings));
  for (const sc of small) {
    const best = nearestCentroid(centroidOf(sc, embeddings), largeCentroids);
    large[best] = large[best].concat(sc);
  }
  return large;
}

// ONE flat `Float32Array` (`i * n + j`), also the CLUSTER matrix kept current
// by Lance-Williams; half the bytes of nested arrays. Tested: allocated once.
function buildDistanceMatrix(embeddings: readonly Float32Array[]): Float32Array {
  const n = embeddings.length;
  const dist = new Float32Array(n * n);
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const d = cosineDistance(embeddings[i], embeddings[j]);
      dist[i * n + j] = d;
      dist[j * n + i] = d;
    }
  }
  return dist;
}

function shouldStopMerging(closestDistance: number, options: ClusterOptions): boolean {
  return options.mode === "auto" && closestDistance > options.distanceThreshold;
}

/** Empty input → `[]`; a single embedding → `[0]`. */
export function clusterEmbeddings(
  embeddings: readonly Float32Array[],
  options: ClusterOptions,
): number[] {
  const n = embeddings.length;
  if (n === 0) return [];
  if (n === 1) return [0];

  const state = initialLinkageState(buildDistanceMatrix(embeddings), n);
  const targetK = options.mode === "fixed" ? Math.max(1, Math.min(options.k, n)) : 1;

  while (state.clusterCount > targetK) {
    const pair = findClosestPair(state);
    if (!pair || shouldStopMerging(pair.distance, options)) break;
    mergeClusters(state, pair.i, pair.j);
  }

  let clusters = remainingClusters(state);

  // Auto mode only; after the threshold cut, before labelling.
  if (options.mode === "auto" && options.minClusterSize && options.minClusterSize > 1) {
    clusters = absorbSmallClusters(clusters, embeddings, options.minClusterSize);
  }

  // Label by first appearance: order by smallest member index.
  const ordered = clusters
    .map((members) => ({ members, first: Math.min(...members) }))
    .sort((x, y) => x.first - y.first);

  const labels = new Array<number>(n).fill(0);
  ordered.forEach((cluster, label) => {
    for (const idx of cluster.members) labels[idx] = label;
  });
  return labels;
}

/**
 * Folds clusters below `minShare` of reliable speech TIME into the nearest
 * survivor, in one pass. Unchanged when nothing falls below it or when NOTHING
 * clears it (all equally quiet: do not collapse to one).
 */
function absorbQuietSpeakers(
  clusters: number[][],
  embeddings: readonly Float32Array[],
  durationsMs: readonly number[],
  minShare?: number,
): number[][] {
  if (!minShare || minShare <= 0 || clusters.length < 2) return clusters;

  const speechMs = (members: readonly number[]) =>
    members.reduce((sum, i) => sum + (durationsMs[i] ?? 0), 0);
  const totalMs = clusters.reduce((sum, c) => sum + speechMs(c), 0);
  if (totalMs <= 0) return clusters;

  const keep = clusters.filter((c) => speechMs(c) / totalMs >= minShare);
  const quiet = clusters.filter((c) => speechMs(c) / totalMs < minShare);
  if (keep.length === 0 || quiet.length === 0) return clusters;

  const keepCentroids = keep.map((c) => centroidOf(c, embeddings));
  for (const q of quiet) {
    const best = nearestCentroid(centroidOf(q, embeddings), keepCentroids);
    keep[best] = keep[best].concat(q);
  }
  return keep;
}

const RECUT_STEP = 0.05;
const RECUT_FLOOR = 0.15;

/** Time-, not count-based: artifact clusters hold little speech, so they fold first (ADR-0006). */
function foldToCount(
  clusters: number[][],
  embeddings: readonly Float32Array[],
  durationsMs: readonly number[],
  k: number,
): number[][] {
  const speechMs = (c: readonly number[]) => c.reduce((sum, i) => sum + (durationsMs[i] ?? 0), 0);
  let out = clusters.map((c) => c.slice());
  while (out.length > k) {
    let smallest = 0;
    for (let i = 1; i < out.length; i++)
      if (speechMs(out[i]) < speechMs(out[smallest])) smallest = i;
    const folded = out[smallest];
    out = out.filter((_, i) => i !== smallest);
    const best = nearestCentroid(
      centroidOf(folded, embeddings),
      out.map((c) => centroidOf(c, embeddings)),
    );
    out[best] = out[best].concat(folded);
  }
  return out;
}

interface KnownCountContext {
  /** Maps phase-1 positions to original segment indices. */
  reliable: readonly number[];
  embeddings: readonly Float32Array[];
  durationsMs: readonly number[];
  clustering: ClusterOptions;
}

function knownCount(options: DurationGuardedClusterOptions): number | undefined {
  const k = options.knownSpeakerCount;
  return k && k >= 1 ? k : undefined;
}

function groupByLabel(labels: readonly number[], members: readonly number[]): number[][] {
  const groups = new Map<number, number[]>();
  labels.forEach((label, j) => {
    const arr = groups.get(label);
    if (arr) arr.push(members[j]);
    else groups.set(label, [members[j]]);
  });
  return [...groups.values()];
}

/** Too many clusters: fold down; too few: re-cut lower, then fold back down (ADR-0006). */
function reconcileToKnownCount(
  clusters: number[][],
  ctx: KnownCountContext,
  k: number,
): number[][] {
  const { reliable, embeddings, durationsMs, clustering } = ctx;
  let out = clusters;
  if (out.length < k && clustering.mode === "auto") {
    for (
      let t = clustering.distanceThreshold - RECUT_STEP;
      t >= RECUT_FLOOR - 1e-9 && out.length < k;
      t -= RECUT_STEP
    ) {
      const labels = clusterEmbeddings(
        reliable.map((i) => embeddings[i]),
        { mode: "auto", distanceThreshold: t },
      );
      const regrouped = groupByLabel(labels, reliable);
      if (regrouped.length > out.length) out = regrouped;
    }
  }
  return out.length > k ? foldToCount(out, embeddings, durationsMs, k) : out;
}

/** A segment under one Fbank frame (25 ms) pools to an all-zero embedding at distance exactly 1 from every centroid: it cannot pick a speaker, only be handed one (R10). */
function hasSignal(embedding: Float32Array | undefined): boolean {
  if (!embedding) return false;
  for (let i = 0; i < embedding.length; i++) if (embedding[i] !== 0) return true;
  return false;
}

/**
 * Fills signal-less gaps from the temporally nearest labelled segment (`raw`
 * is in time order). A tie goes to the EARLIER one, so the result does not
 * depend on scan direction. Callers guarantee one labelled entry. Without it
 * the strict `<` gives every gap to centroid 0, an arbitrary speaker (R10).
 */
function inheritFromNearestLabelled(raw: readonly (number | undefined)[]): number[] {
  const n = raw.length;
  const out = new Array<number>(n).fill(0);

  const fromLeft = new Array<number>(n).fill(Infinity);
  const leftLabel = new Array<number | undefined>(n).fill(undefined);
  let lastLabel: number | undefined;
  let lastIdx = -1;
  for (let i = 0; i < n; i++) {
    if (raw[i] !== undefined) {
      lastLabel = raw[i];
      lastIdx = i;
    }
    if (lastLabel !== undefined) {
      leftLabel[i] = lastLabel;
      fromLeft[i] = i - lastIdx;
    }
  }

  // Backward sweep wins only where STRICTLY closer: ties go left.
  lastLabel = undefined;
  lastIdx = -1;
  for (let i = n - 1; i >= 0; i--) {
    if (raw[i] !== undefined) {
      lastLabel = raw[i];
      lastIdx = i;
    }
    const fromRight = lastLabel === undefined ? Infinity : lastIdx - i;
    const chosen = fromRight < fromLeft[i] ? lastLabel : leftLabel[i];
    out[i] = chosen ?? 0;
  }
  return out;
}

function relabelByFirstAppearance(raw: readonly number[]): number[] {
  const remap = new Map<number, number>();
  let next = 0;
  return raw.map((g) => {
    let label = remap.get(g);
    if (label === undefined) {
      label = next++;
      remap.set(g, label);
    }
    return label;
  });
}

/** Purely observational: traces a collapsed speaker count to phase 1 or the share floor. */
export interface ClusterDiagnostics {
  segments: number;
  reliable: number;
  /** Reliable speech time (ms) per cluster, descending — BEFORE the share floor. */
  phase1DurationsMs: number[];
  /** The same AFTER the share floor. */
  keptDurationsMs: number[];
}

export interface DurationGuardedClusterOptions {
  /** Applied to the RELIABLE subset only. */
  clustering: ClusterOptions;
  /** Never affects the result. */
  onDiagnostics?: (info: ClusterDiagnostics) => void;
  /** Minimum share (0..1) of reliable SPEECH TIME to count as a speaker, else folded into the nearest survivor; relative because pyannote's absolute floor deleted real minority speakers (ADR-0006). */
  minSpeakerShare?: number;
  /**
   * The count the USER stated: skips `minSpeakerShare` and corrects the
   * threshold cut. Deliberately NOT agglomerative-to-k, which merges two real
   * voices before an artifact cluster (ADR-0006). If k voices cannot be
   * separated, the smaller count stays: never fabricate a speaker.
   */
  knownSpeakerCount?: number;
  /** Short segments embed noisily and would each become a spurious speaker; they are still LABELLED, never clustered. */
  minReliableDurationMs: number;
}

/**
 * Two-phase (SD-1): cluster the reliable segments to fix count + centroids,
 * then assign EVERY segment to its nearest centroid. Fewer than 2 reliable →
 * cluster everything. `embeddings` must be in segment TIME order (R10); `durationsMs[i]` belongs to `embeddings[i]`.
 */
export function clusterWithDurationGuard(
  embeddings: readonly Float32Array[],
  durationsMs: readonly number[],
  options: DurationGuardedClusterOptions,
): number[] {
  const n = embeddings.length;
  if (n === 0) return [];

  // Segments with no signal take no part in ANY speaker decision (R10); labelled last.
  const voiced: number[] = [];
  for (let i = 0; i < n; i++) if (hasSignal(embeddings[i])) voiced.push(i);
  // No signal anywhere: one speaker is the only honest answer.
  if (voiced.length === 0) return new Array<number>(n).fill(0);

  const reliable: number[] = [];
  for (const i of voiced) if (durationsMs[i] >= options.minReliableDurationMs) reliable.push(i);
  if (reliable.length < 2) return clusterAllVoiced(embeddings, voiced, options);

  const reliableLabels = clusterEmbeddings(
    reliable.map((i) => embeddings[i]),
    options.clustering,
  );
  const phase1 = groupByLabel(reliableLabels, reliable);
  // A stated count wins over the share floor.
  const { clustering } = options;
  const k = knownCount(options);
  const clusters =
    k !== undefined
      ? reconcileToKnownCount(phase1, { reliable, embeddings, durationsMs, clustering }, k)
      : absorbQuietSpeakers(phase1, embeddings, durationsMs, options.minSpeakerShare);

  if (options.onDiagnostics) {
    const totalMs = (group: readonly number[][]) =>
      group.map((c) => c.reduce((sum, i) => sum + (durationsMs[i] ?? 0), 0)).sort((a, b) => b - a);
    options.onDiagnostics({
      segments: n,
      reliable: reliable.length,
      phase1DurationsMs: totalMs(phase1),
      keptDurationsMs: totalMs(clusters),
    });
  }

  // Phase 2: voiced segments take the nearest centroid; the rest inherit (R10).
  const centroids = clusters.map((m) => centroidOf(m, embeddings));
  return relabelByFirstAppearance(
    inheritFromNearestLabelled(nearestCentroidLabels(embeddings, voiced, centroids)),
  );
}

// Nothing reliable: cluster everything; a stated count is honoured directly (degenerate input, nothing to protect).
function clusterAllVoiced(
  embeddings: readonly Float32Array[],
  voiced: readonly number[],
  options: DurationGuardedClusterOptions,
): number[] {
  const k = knownCount(options);
  const voicedLabels = clusterEmbeddings(
    voiced.map((i) => embeddings[i]),
    k !== undefined ? { mode: "fixed", k } : options.clustering,
  );
  const raw = new Array<number | undefined>(embeddings.length).fill(undefined);
  voiced.forEach((i, j) => {
    raw[i] = voicedLabels[j];
  });
  return relabelByFirstAppearance(inheritFromNearestLabelled(raw));
}

function nearestCentroidLabels(
  embeddings: readonly Float32Array[],
  voiced: readonly number[],
  centroids: readonly Float32Array[],
): (number | undefined)[] {
  const raw = new Array<number | undefined>(embeddings.length).fill(undefined);
  for (const i of voiced) raw[i] = nearestCentroid(embeddings[i], centroids);
  return raw;
}
