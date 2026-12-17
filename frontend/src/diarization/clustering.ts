/**
 * Cosine-distance agglomerative clustering (average linkage) — the pure,
 * model-free core of speaker grouping (SD-1). Groups per-segment speaker
 * embeddings into global speakers, unit-testable with synthetic vectors.
 *
 * Complexity: the per-merge closest-pair search scans all active cluster
 * pairs, so the merge loop is O(n²) per merge and Θ(n³) overall — the flat
 * `Float32Array` distance matrix and the Lance-Williams update are constant-
 * factor wins, not a complexity-class change. This module's own memory
 * ceiling is ~11 000 segments (n²×4 B ≈ 500 MB for the flat matrix), where
 * cubic growth would start to make the merge loop's complexity class, not
 * just its constant, matter — that is the number that would justify a
 * nearest-neighbour-chain algorithm (deliberately not built here).
 *
 * Two stopping modes:
 *  - `auto`: keep merging the two closest clusters until the closest pair's
 *    average-linkage cosine distance exceeds `distanceThreshold` — the
 *    default when the speaker count is unknown.
 *  - `fixed`: keep merging until exactly `k` clusters remain.
 *
 * Labels returned are 0-based and assigned by first appearance, so the
 * output is deterministic regardless of internal merge order.
 */

import { findClosestPair, initialLinkageState, mergeClusters, remainingClusters } from "./linkage";

export type ClusterOptions =
  | {
      mode: "auto";
      distanceThreshold: number;
      /**
       * pyannote's `min_cluster_size` (speaker-diarization-3.1): after the
       * threshold cut, any cluster with fewer than this many segments is
       * absorbed into its nearest LARGE cluster (by centroid cosine distance)
       * rather than surviving as its own speaker. This is what stops short,
       * noisily-embedded interjection segments ("Ja", "oder?" — "yes",
       * "right?") from each becoming a spurious singleton speaker. Omit/≤1 to disable.
       */
      minClusterSize?: number;
    }
  | { mode: "fixed"; k: number };

/**
 * Cosine distance in [0, 2]: `1 - cosineSimilarity`. Identical direction → 0,
 * orthogonal → 1, opposite → 2. A zero-norm vector (no signal) has no defined
 * direction, so it is treated as maximally dissimilar (distance 1) rather than
 * producing a NaN that would poison the whole linkage.
 */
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

/** Mean vector of the given members' embeddings (cosine distance normalizes internally, so no L2 step needed here). */
function centroidOf(members: readonly number[], embeddings: readonly Float32Array[]): Float32Array {
  const dim = embeddings[0]?.length ?? 0;
  const c = new Float32Array(dim);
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

/**
 * pyannote's `min_cluster_size` cleanup: reassign every cluster smaller than
 * `minSize` into the nearest LARGE cluster (≥ `minSize`) by centroid cosine
 * distance, in one pass against the original large centroids (matching
 * pyannote's `argmin(cdist(small, large))`). No large cluster to absorb into
 * (all clusters are small) → returned unchanged.
 */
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

// The symmetric pairwise distance matrix, flat: ONE `Float32Array` of n²
// entries indexed `i * n + j`, not n JS arrays of doubles — half the bytes,
// no per-row object overhead. Reaches 500 MB around 11 000 segments, the
// stated ceiling. Also the CLUSTER distance matrix: row/column `i` holds
// the current cluster represented by `i`, kept up to date by Lance-Williams.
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

// Auto mode stops as soon as even the closest pair is too far apart to be
// the same speaker.
function shouldStopMerging(closestDistance: number, options: ClusterOptions): boolean {
  return options.mode === "auto" && closestDistance > options.distanceThreshold;
}

/**
 * Assigns each embedding a 0-based cluster label. Empty input → `[]`; a single
 * embedding → `[0]`. See the file header for the two stopping modes and the
 * first-appearance labelling guarantee.
 */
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

  // pyannote min_cluster_size cleanup (auto mode only): fold small clusters
  // into their nearest large one so short/noisy segments don't inflate the
  // speaker count. Runs after the threshold cut, before labelling.
  if (options.mode === "auto" && options.minClusterSize && options.minClusterSize > 1) {
    clusters = absorbSmallClusters(clusters, embeddings, options.minClusterSize);
  }

  // Label by first appearance: order clusters by their smallest member index,
  // then stamp each member with that order position.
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
 * Folds phase-1 clusters holding less than `minShare` of the total reliable
 * speech TIME into their nearest surviving cluster (by centroid cosine
 * distance, one pass against the surviving centroids — pyannote's
 * `argmin(cdist(small, large))` shape, but with a relative, duration-weighted
 * criterion; see `DurationGuardedClusterOptions.minSpeakerShare` for why).
 * Returns the input unchanged when `minShare` is absent/≤0, when nothing falls
 * below it, or when NOTHING clears it (all clusters equally quiet → keep them
 * all rather than arbitrarily collapsing to one).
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

/** How far each re-cut step lowers the threshold when hunting for `knownSpeakerCount` clusters, and where the hunt gives up. */
const RECUT_STEP = 0.05;
const RECUT_FLOOR = 0.15;

/**
 * Folds the smallest cluster (by reliable speech TIME) into its nearest
 * neighbour (centroid cosine distance) until exactly `k` remain. Time-, not
 * count-based, for the same reason as `minSpeakerShare`: an artifact cluster
 * holds little speech, a real voice holds a lot — so artifacts fold first.
 */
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

/**
 * Reconciles the phase-1 clusters with the user-stated speaker count (see
 * `knownSpeakerCount` doc): fold down when too many; re-cut lower (then fold
 * back down) when too few.
 */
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

/**
 * Whether an embedding carries any speaker evidence at all. A segment shorter
 * than one Fbank frame (25 ms) yields zero frames (`features.ts:199`), which
 * pools to an all-zero embedding (`embedding.ts:104-109`). Cosine distance from
 * that vector to every centroid is exactly 1 (see `cosineDistance`), so such a
 * fragment cannot pick a speaker — it can only be handed one.
 */
function hasSignal(embedding: Float32Array | undefined): boolean {
  if (!embedding) return false;
  for (let i = 0; i < embedding.length; i++) if (embedding[i] !== 0) return true;
  return false;
}

/**
 * Fills the gaps in `raw` (segments with no embedding signal) from the
 * temporally nearest segment that has one. `raw` is indexed in segment time
 * order, so index distance is time distance. A gap exactly between two labelled
 * neighbours inherits the EARLIER one, which makes the result independent of
 * scan direction. Callers guarantee at least one labelled entry.
 *
 * This is R10's remedy: without it the nearest-centroid loop's strict `<` gives
 * every signal-less fragment to centroid 0 — an arbitrary speaker presented as
 * a determination. Inheriting keeps the fragment in the timeline (where
 * `mergeAdjacentSameSpeaker` folds it into its neighbour's turn) instead of
 * dropping text, without inventing evidence that was never measured.
 */
function inheritFromNearestLabelled(raw: readonly (number | undefined)[]): number[] {
  const n = raw.length;
  const out = new Array<number>(n).fill(0);

  // Forward sweep: nearest labelled entry at or before i, and how far away.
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

  // Backward sweep: it only wins where it is STRICTLY closer, so ties go left.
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

/** Renumbers arbitrary group ids to 0-based labels by first appearance (group of the first element → 0, next new group → 1, …). */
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

/**
 * What the two decisions inside `clusterWithDurationGuard` actually saw —
 * purely observational, so a collapsed speaker count can be traced to phase 1
 * (clusters never separated) or the share floor (a real speaker folded away).
 */
export interface ClusterDiagnostics {
  /** Total segments, and how many cleared `minReliableDurationMs` to take part in phase 1. */
  segments: number;
  reliable: number;
  /** Reliable speech time (ms) per phase-1 cluster, descending — BEFORE the share floor. */
  phase1DurationsMs: number[];
  /** Reliable speech time (ms) per surviving cluster, descending — AFTER the share floor. */
  keptDurationsMs: number[];
}

export interface DurationGuardedClusterOptions {
  /** Clustering applied to the RELIABLE subset only, to establish the speakers + their centroids. */
  clustering: ClusterOptions;
  /** Optional observer for the numbers behind the outcome (see `ClusterDiagnostics`). Never affects the result. */
  onDiagnostics?: (info: ClusterDiagnostics) => void;
  /**
   * Minimum share (0..1) of all reliable SPEECH TIME a phase-1 cluster must
   * hold to count as its own speaker; below it, the cluster is folded into its
   * nearest surviving one. Omit to keep every cluster.
   *
   * This replaces pyannote's absolute `min_cluster_size` (12), which cannot
   * transfer to this pipeline: it was tuned for pyannote's dense segmentation
   * (hundreds of regions), while phase 1 here sees only the reliable subset —
   * a few dozen segments — so an absolute floor deleted real minority speakers
   * on short recordings.
   * A SHARE scales with the recording instead: a genuine second voice in a
   * 2-speaker conversation holds tens of percent, while a cluster split off a
   * handful of oddly-embedded segments holds a few. Duration-weighted, not
   * count-weighted, because one 10 s turn is stronger evidence for a speaker
   * than three 1.6 s ones.
   */
  minSpeakerShare?: number;
  /**
   * The speaker count the USER stated (they usually know it). When set, it
   * overrides both automatic count decisions: the share floor
   * (`minSpeakerShare` is skipped — a quiet real speaker must survive when
   * the user said they exist) and, when the threshold cut finds a different
   * count, the reconciliation below.
   *
   * Deliberately NOT implemented as plain agglomerative-to-k
   * (`ClusterOptions`'s `fixed` mode): merging until k remain merges by
   * closest pair, and two real voices are typically closer to each other
   * than a far-off artifact cluster — so fixed-k=2 would happily produce
   * [both-voices-merged, artifact]. Instead the natural threshold cut runs
   * first and the count only CORRECTS it:
   *  - too many clusters → fold the smallest (by reliable speech time) into
   *    its nearest neighbour until k remain — artifacts hold little time, so
   *    they fold first;
   *  - too few → re-cut the reliable subset at progressively lower thresholds
   *    until at least k clusters appear, then fold back down to k. If even the
   *    lowest re-cut can't separate k voices, the result keeps the smaller
   *    count — never fabricate a speaker out of nothing.
   */
  knownSpeakerCount?: number;
  /**
   * Minimum segment duration (ms) to count as "reliable". Only reliable
   * segments define the speaker set (their embeddings are trustworthy); short
   * segments embed noisily and, clustered directly, each becomes a spurious
   * speaker. Short segments are still LABELLED — assigned to the nearest speaker
   * centroid — they just never form their own cluster.
   */
  minReliableDurationMs: number;
}

/**
 * Two-phase, duration-guarded clustering (SD-1): cluster only the reliable
 * (long-enough) segments to fix the speaker COUNT + centroids, then assign
 * EVERY segment (short and long) to its nearest speaker centroid by cosine
 * distance. This is the fix for a real recording clustering into far too many
 * speakers — the speaker count is driven by trustworthy embeddings, not by
 * hundreds of noisy sub-second interjection segments. `durationsMs[i]` is the
 * duration of `embeddings[i]`'s segment. Falls back to clustering everything
 * when there are fewer than 2 reliable segments (nothing to define speakers).
 *
 * `embeddings` is expected in segment TIME order (as `diarize` supplies it):
 * a segment with no embedding signal has no speaker evidence of its own and
 * inherits its temporal neighbour's speaker (R10, see `hasSignal`).
 */
export function clusterWithDurationGuard(
  embeddings: readonly Float32Array[],
  durationsMs: readonly number[],
  options: DurationGuardedClusterOptions,
): number[] {
  const n = embeddings.length;
  if (n === 0) return [];

  // Segments with no embedding signal take no part in ANY speaker decision
  // (R10): they cannot define a speaker, cannot be clustered, and cannot pick a
  // centroid. They are labelled last, from their temporal neighbour.
  const voiced: number[] = [];
  for (let i = 0; i < n; i++) if (hasSignal(embeddings[i])) voiced.push(i);
  // Nothing anywhere carries signal — there is no evidence to distinguish
  // anyone, so one speaker is the only honest answer.
  if (voiced.length === 0) return new Array<number>(n).fill(0);

  const reliable: number[] = [];
  for (const i of voiced) if (durationsMs[i] >= options.minReliableDurationMs) reliable.push(i);
  if (reliable.length < 2) return clusterAllVoiced(embeddings, voiced, options);

  // Phase 1: cluster the reliable segments → one centroid per speaker.
  const reliableLabels = clusterEmbeddings(
    reliable.map((i) => embeddings[i]),
    options.clustering,
  );
  const phase1 = groupByLabel(reliableLabels, reliable);
  // User-stated count wins over both automatic count decisions; otherwise the
  // share floor guards against artifact clusters (see the option docs).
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

  // Phase 2: assign every segment that has signal to its nearest speaker
  // centroid; the rest inherit their temporal neighbour's speaker (R10).
  const centroids = clusters.map((m) => centroidOf(m, embeddings));
  return relabelByFirstAppearance(
    inheritFromNearestLabelled(nearestCentroidLabels(embeddings, voiced, centroids)),
  );
}

// Fallback when nothing is reliable enough to define speakers: cluster
// everything — honoring a user-stated count directly (degenerate input, so
// plain agglomerative-to-k is fine here; there is no artifact/voice split to
// protect, see `knownSpeakerCount`).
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
