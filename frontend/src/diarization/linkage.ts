export interface LinkageState {
  n: number;
  dist: Float32Array;
  members: number[][];
  active: Uint8Array;
  size: Int32Array;
  clusterCount: number;
}

export interface ClosestPair {
  i: number;
  j: number;
  distance: number;
}

// A cluster lives at its smallest member index (merges fold the higher into the lower), so
// ascending scans keep the strict-`<` tie-break (first closest pair wins) stable.
export function initialLinkageState(dist: Float32Array, n: number): LinkageState {
  return {
    n,
    dist,
    members: Array.from({ length: n }, (_, i) => [i]),
    active: new Uint8Array(n).fill(1),
    size: new Int32Array(n).fill(1),
    clusterCount: n,
  };
}

// O(n²) PER MERGE (see ADR-0006). `null` when no pair is comparable (NaN never beats Infinity).
export function findClosestPair(state: LinkageState): ClosestPair | null {
  const { n, dist, active } = state;
  let bestI = -1;
  let bestJ = -1;
  let bestDist = Infinity;
  for (let i = 0; i < n; i++) {
    if (!active[i]) continue;
    const row = i * n;
    for (let j = i + 1; j < n; j++) {
      if (!active[j]) continue;
      const d = dist[row + j];
      if (d < bestDist) {
        bestDist = d;
        bestI = i;
        bestJ = j;
      }
    }
  }
  return bestI < 0 ? null : { i: bestI, j: bestJ, distance: bestDist };
}

// Lance-Williams update, EXACT for average linkage (same distances as recomputing from members).
// Requires `into < absorbed`: the lower representative must survive.
export function mergeClusters(state: LinkageState, into: number, absorbed: number): void {
  const { n, dist, members, active, size } = state;
  const ni = size[into];
  const nj = size[absorbed];
  for (let k = 0; k < n; k++) {
    if (!active[k] || k === into || k === absorbed) continue;
    const merged = (ni * dist[into * n + k] + nj * dist[absorbed * n + k]) / (ni + nj);
    dist[into * n + k] = merged;
    dist[k * n + into] = merged;
  }
  const moved = members[absorbed];
  for (let m = 0; m < moved.length; m++) members[into].push(moved[m]);
  size[into] = ni + nj;
  active[absorbed] = 0;
  state.clusterCount--;
}

export function remainingClusters(state: LinkageState): number[][] {
  const clusters: number[][] = [];
  for (let i = 0; i < state.n; i++) if (state.active[i]) clusters.push(state.members[i]);
  return clusters;
}
