/**
 * Finalized-transcript store, kept outside React's render path (R14). A
 * `useSyncExternalStore`-shaped store so `LiveTranscript.tsx` can append tens
 * of thousands of segments without funnelling every one through a React
 * state setter.
 *
 * Append-only (KTD6) and O(1) amortized per `append()`: the underlying array
 * is mutated in place with `push` rather than copied, since an O(n) copy per
 * append would make a long session O(n²). Existing segment objects are never
 * reallocated or mutated after being appended, so a `React.memo`-wrapped row
 * keyed by `seq` sees a stable identity across later appends.
 *
 * Bounded per R14: once the display reaches `DISPLAY_CAP + TRIM_CHUNK`
 * segments, the oldest rows are dropped back down to `DISPLAY_CAP` — so it
 * holds up to `DISPLAY_CAP + TRIM_CHUNK - 1`, evicted in batches (amortized
 * O(1), not a slice on every append). `seq` keeps counting monotonically
 * across an eviction; it is never reused.
 * The plain `.txt`/`.srt` exports are independent, complete writers fed off
 * the engine stream — eviction never touches them. The SPEAKER pass, though,
 * aligns against THIS store's snapshot, so past the cap the speaker export
 * covers only the newest window. Accepted, not a bug: 40k segments is well
 * over 60 hours of speech, and the complete rows already sit in the session
 * store should that ever need feeding from there.
 */

/** One finalized transcript segment. Mirrors `TranscriptMessage`'s `final` variant (U4), plus a store-assigned `seq`. */
export interface TranscriptSegment {
  /** Monotonically increasing, store-assigned identity — stable for the segment's lifetime (never reused/reassigned). */
  readonly seq: number;
  readonly text: string;
  readonly startMs: number;
  readonly endMs: number;
  /** Reserved for post-hoc diarization's alignment output; unpopulated for now. */
  readonly speaker?: string;
}

/** What a caller supplies to `append()` — everything but the store-assigned `seq`. */
export type NewTranscriptSegment = Omit<TranscriptSegment, "seq">;

/**
 * The `useSyncExternalStore` snapshot. A fresh object is handed out by
 * every `append()` (identity change = "the store changed" per the
 * `useSyncExternalStore` contract) while `segments` itself keeps its
 * identity across an append — only new elements are appended, so most of
 * the existing element identities are also stable across snapshots.
 */
export interface TranscriptStoreSnapshot {
  readonly segments: readonly TranscriptSegment[];
}

type Listener = () => void;

/** R14: the display store's fixed capacity — the newest window it keeps, in segments. */
export const DISPLAY_CAP = 40_000;

/** How many of the oldest segments are dropped per eviction, once the length reaches `DISPLAY_CAP + TRIM_CHUNK` — batched so eviction stays amortized O(1) per `append()`, not an O(n) slice on every call. */
const TRIM_CHUNK = 1_000;

export class TranscriptStore {
  readonly #segments: TranscriptSegment[] = [];
  readonly #listeners = new Set<Listener>();
  #nextSeq = 0;
  #snapshot: TranscriptStoreSnapshot;

  constructor() {
    this.#snapshot = { segments: this.#segments };
  }

  /** Appends one finalized segment, assigning it the next `seq`, and notifies subscribers. Returns the stored segment (with its assigned `seq`). */
  append = (segment: NewTranscriptSegment): TranscriptSegment => {
    const withSeq: TranscriptSegment = { ...segment, seq: this.#nextSeq };
    this.#nextSeq += 1;
    this.#segments.push(withSeq);
    // Amortized eviction (R14): trim only once the array has grown a full
    // TRIM_CHUNK past DISPLAY_CAP, down to the newest DISPLAY_CAP — an O(n)
    // slice that happens once every TRIM_CHUNK appends, not every append.
    if (this.#segments.length >= DISPLAY_CAP + TRIM_CHUNK) {
      this.#segments.splice(0, this.#segments.length - DISPLAY_CAP);
    }
    // A new wrapper object, not a copy of `#segments` — see the class
    // doc comment for why this stays O(1) at 40k+ segments.
    this.#snapshot = { segments: this.#segments };
    for (const listener of this.#listeners) listener();
    return withSeq;
  };

  /** `useSyncExternalStore`'s `subscribe` — registers `listener` to be called after every `append()`, returns an unsubscribe function. */
  subscribe = (listener: Listener): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  /**
   * Empties the store for a fresh session — used before a new recording or an
   * import/meeting post-hoc transcription so its transcript never inherits a
   * previous session's segments. Clears the segments in place (array identity
   * kept), resets the `seq` counter, hands out a new snapshot object, and
   * notifies subscribers so any `LiveTranscript` re-renders empty.
   */
  reset = (): void => {
    this.#segments.length = 0;
    this.#nextSeq = 0;
    this.#snapshot = { segments: this.#segments };
    for (const listener of this.#listeners) listener();
  };

  /** `useSyncExternalStore`'s `getSnapshot` — same object reference between appends, a new one after. */
  getSnapshot = (): TranscriptStoreSnapshot => this.#snapshot;

  get size(): number {
    return this.#segments.length;
  }
}
