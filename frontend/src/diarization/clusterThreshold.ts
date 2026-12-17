/**
 * Default auto-clustering cosine-distance threshold — hardware-calibrated.
 * pyannote-3.1's frozen value (0.7045) does not transfer: it assumes
 * centroid linkage, `clustering.ts` runs average linkage, and the distance
 * scale of this JS feature chain differs. On a real 2-speaker interview the
 * measured threshold sweep separated voices at every cut in [0.35, 0.55]
 * and collapsed them from 0.65 up; 0.5 keeps margin on both sides of that
 * cliff. One recording's calibration — the `[diarize]` sweep log exists so
 * the next run can re-judge it.
 */
export const DEFAULT_CLUSTER_THRESHOLD = 0.5;
