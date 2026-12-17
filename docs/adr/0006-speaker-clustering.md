# ADR-0006: Speakers come from two-phase, duration-guarded average-linkage clustering, corrected by a stated count

- **Status**: accepted
- **Date**: 2026-12-17

## Context and decision

`diarization/clustering.ts` is the pure, model-free core of speaker grouping (SD-1). What its comments
state:

- **Cosine-distance agglomerative clustering, average linkage.** Two stopping modes: `auto` merges until
  the closest pair's distance exceeds `distanceThreshold`; `fixed` until exactly `k` remain. Labels are
  0-based by first appearance, so the output does not depend on internal merge order. A zero-norm vector
  has distance 1 to everything, not a NaN that would poison the linkage.
- **Cubic and memory-bound, on purpose.** The closest-pair search scans all active pairs: O(n²) per merge,
  Θ(n³) overall. The flat `Float32Array` distance matrix (n² entries at `i * n + j`, half the bytes of
  arrays of doubles) and the Lance-Williams update are constant-factor wins. The module's ceiling is about
  11 000 segments (about 500 MB); that is where a nearest-neighbour-chain algorithm would be justified,
  and it is deliberately not built.
- **Phase 1 clusters only reliable segments (SD-1).** Segments of at least `minReliableDurationMs` fix the
  speaker count and centroids; short segments embed noisily and would each become a spurious speaker.
  Phase 2 labels every segment by its nearest centroid. Fewer than 2 reliable segments: cluster
  everything, honouring a stated count directly (degenerate input, no artifact/voice split to protect).
- **A duration share, not pyannote's `min_cluster_size`.** The absolute floor (12) was tuned for dense
  segmentation (hundreds of regions); phase 1 here sees a few dozen segments, and the floor deleted real
  minority speakers on short recordings. `minSpeakerShare` is relative and weighted by speech time, since
  one 10 s turn is stronger evidence than three 1.6 s ones. The count-based `minClusterSize` (auto mode)
  remains the pyannote cleanup: one pass against the original large centroids. The absolute value 12 made
  a real 2-speaker interview come out as one speaker, because clustering here runs only on the reliable
  subset (`clusterWithDurationGuard`), where the absolute floor absorbs a genuine minority speaker instead
  of a noisy singleton; the duration guard is already the noise gate the absorb was for. `min_cluster_size`
  is therefore deliberately not set by `session/diarizationRun.ts`; if calibration wants it back it must be
  relative to the population, never an absolute count.
- **A stated speaker count corrects the cut, it is not agglomerative-to-k.** Merging until k remain merges
  the closest pair, and two real voices are typically closer to each other than to a far-off artifact
  cluster, so fixed-k=2 would yield [both voices merged, artifact]. The natural threshold cut runs first.
  Too many clusters: fold the smallest by speech time into its nearest neighbour (artifacts hold little
  time, so they fold first). Too few: re-cut at thresholds lowered by `RECUT_STEP` down to `RECUT_FLOOR`,
  then fold to k; if even that cannot separate k voices, keep the smaller count, never fabricate a speaker.
  A stated count skips the share floor, since a quiet real speaker must survive.
- **No signal, no vote (R10).** A segment shorter than one Fbank frame (25 ms) pools to an all-zero
  embedding, whose cosine distance to every centroid is exactly 1; the strict `<` of the nearest-centroid
  loop would give every such fragment to centroid 0, an arbitrary speaker presented as a determination.
  Such segments take no part in any speaker decision and inherit the temporally nearest labelled segment
  (a tie goes to the earlier one, so the result is independent of scan direction), which keeps them in the
  timeline for `mergeAdjacentSameSpeaker` instead of dropping text. If nothing has signal, there is one
  speaker.
- **Diagnostics only observe.** `onDiagnostics` reports the phase-1 and kept durations so a collapsed
  speaker count can be traced to phase 1 or the share floor; it never affects the result.

## Rejected alternatives

- **Nearest-neighbour-chain**: not built below the memory ceiling above.
- **Plain agglomerative-to-k for a stated count**: merges the real voices, above.
- **pyannote's absolute `min_cluster_size` as the main floor**: deleted real minority speakers, above.

## Enforced by

`clustering.test.ts` with synthetic vectors, including that the distance matrix is allocated once. How the
thresholds behave on real meeting recordings cannot be checked under Node and is a manual milestone.

## Measure

A recording with a stated speaker count yields that count, or the smaller count when even the lowest re-cut cannot separate that many voices (never a fabricated speaker), and a real recording no longer clusters into
far too many speakers.
