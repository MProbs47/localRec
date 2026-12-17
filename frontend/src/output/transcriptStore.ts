/** R14/KTD6: append-only, mutated in place, bounded display store; see ADR-0010. */

/** Mirrors `TranscriptMessage`'s `final` variant (U4), plus a store-assigned `seq`. */
export interface TranscriptSegment {
  /** Never reused, not even across an eviction. */
  readonly seq: number;
  readonly text: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly speaker?: string;
}

export type NewTranscriptSegment = Omit<TranscriptSegment, "seq">;

/** A fresh object per `append()` (the `useSyncExternalStore` change signal); `segments` keeps its identity. */
export interface TranscriptStoreSnapshot {
  readonly segments: readonly TranscriptSegment[];
}

type Listener = () => void;

/** R14: segments kept. */
const DISPLAY_CAP = 40_000;

/** Eviction batch size, so trimming is amortized O(1). */
const TRIM_CHUNK = 1_000;

export class TranscriptStore {
  readonly #segments: TranscriptSegment[] = [];
  readonly #listeners = new Set<Listener>();
  #nextSeq = 0;
  #snapshot: TranscriptStoreSnapshot;

  constructor() {
    this.#snapshot = { segments: this.#segments };
  }

  append = (segment: NewTranscriptSegment): TranscriptSegment => {
    const withSeq: TranscriptSegment = { ...segment, seq: this.#nextSeq };
    this.#nextSeq += 1;
    this.#segments.push(withSeq);
    if (this.#segments.length >= DISPLAY_CAP + TRIM_CHUNK) {
      this.#segments.splice(0, this.#segments.length - DISPLAY_CAP);
    }
    // New wrapper object, not a copy of `#segments` (stays O(1)).
    this.#snapshot = { segments: this.#segments };
    for (const listener of this.#listeners) listener();
    return withSeq;
  };

  subscribe = (listener: Listener): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  /** Clears in place (array identity kept) so a new session never inherits old segments. */
  reset = (): void => {
    this.#segments.length = 0;
    this.#nextSeq = 0;
    this.#snapshot = { segments: this.#segments };
    for (const listener of this.#listeners) listener();
  };

  getSnapshot = (): TranscriptStoreSnapshot => this.#snapshot;

  get size(): number {
    return this.#segments.length;
  }
}
