/** Without a token a second run would silently receive the first run's remaining ranges. Own module: the worker cannot load in Vitest. */

/** Opaque; only compared for equality. */
export type DiarizationRunToken = string;

export interface RunTokenGate {
  /** Every earlier token is stale from here on. */
  next(): DiarizationRunToken;
  require(token: DiarizationRunToken, call: string): void;
  current(): DiarizationRunToken;
}

export function createRunTokenGate(): RunTokenGate {
  // A counter, so a mismatch message says which run was stale and how far behind.
  let sequence = 0;
  let current: DiarizationRunToken = "run-0";

  return {
    next() {
      sequence += 1;
      current = `run-${sequence}`;
      return current;
    },
    require(token, call) {
      if (token === current) return;
      throw new Error(
        `diarization.${call} was called for ${token}, but the worker is on ${current} — ` +
          "two ranged runs overlapped. The stale run is refused rather than mixed into the current one.",
      );
    },
    current() {
      return current;
    },
  };
}
