/**
 * Tells one ranged diarization run from the next, inside the worker. The
 * worker outlives a run and holds exactly one accumulation of segments and
 * embeddings; without a token, a second run started between two ranges of
 * the first would have its remaining ranges silently added to the SECOND
 * run's accumulator, mixing two recordings into one speaker count with
 * nothing throwing. With a token, the stale call is refused loudly instead.
 * Lives in its own module because `diarization.worker.ts` is a composition
 * root that cannot be loaded in Vitest.
 */

/** Identifies ONE ranged run. Opaque to the caller; only ever compared for equality. */
export type DiarizationRunToken = string;

export interface RunTokenGate {
  /** Starts a new run and returns its token. Every earlier token is stale from here on. */
  next(): DiarizationRunToken;
  /** Throws unless `token` names the run started most recently. `call` names the method, for the message. */
  require(token: DiarizationRunToken, call: string): void;
  /** The token of the current run — for a caller that needs to report it. */
  current(): DiarizationRunToken;
}

export function createRunTokenGate(): RunTokenGate {
  // A counter rather than a random id: it is only compared for equality within
  // one worker, and a counter makes a mismatch message say which run was stale
  // and how far behind it was.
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
