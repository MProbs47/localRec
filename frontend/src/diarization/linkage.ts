/** The mutable cluster state of the average-linkage merge loop in `clusterEmbeddings`. */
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

// A cluster lives at its representative's original index — always the
// SMALLEST member index, because the merge below always folds the higher
// representative into the lower. Scanning active representatives in ascending
// order therefore enumerates cluster pairs in exactly the order the previous
// compacted-array implementation did, which is what keeps the strict-`<`
// tie-break (first closest pair found wins) producing identical clusters.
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

// Find the closest pair of clusters — an O(1) matrix read per pair
// instead of an O(members) rescan of both clusters, which was the actual
// cost win (see the file header). This search still has to look at every
// active pair, so it stays O(n²) PER MERGE regardless.
// `null` when no pair is comparable (NaN distances never beat Infinity).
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

// Lance-Williams update for average linkage:
//   d(i∪j, k) = (nᵢ·d(i,k) + nⱼ·d(j,k)) / (nᵢ + nⱼ)
// For average linkage this is EXACT, not an approximation — it produces the
// same distances recomputing from members would, which is why this is a
// cost fix and not a change to how speakers are grouped.
// Merges cluster j into i and retires j.
export function mergeClusters(state: LinkageState, bestI: number, bestJ: number): void {
  const { n, dist, members, active, size } = state;
  const ni = size[bestI];
  const nj = size[bestJ];
  for (let k = 0; k < n; k++) {
    if (!active[k] || k === bestI || k === bestJ) continue;
    const merged = (ni * dist[bestI * n + k] + nj * dist[bestJ * n + k]) / (ni + nj);
    dist[bestI * n + k] = merged;
    dist[k * n + bestI] = merged;
  }
  const absorbed = members[bestJ];
  for (let m = 0; m < absorbed.length; m++) members[bestI].push(absorbed[m]);
  size[bestI] = ni + nj;
  active[bestJ] = 0;
  state.clusterCount--;
}
