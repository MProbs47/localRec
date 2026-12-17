/**
 * Pseudo-live: Whisper only transcribes finished batches, so mic PCM accumulates in a rolling buffer and
 * the not-yet-committed tail is transcribed per tick. Overlap/dedup is in `rangeWindowing.ts` (ADR-0009).
 * Pure logic with injected fakes; real live-feel (RTF, latency, WebGPU backlog) is a manual milestone.
 */
import type { TranscribeOptions, TranscriptSegment } from "../worker/model/transcriptionEngine";
import { commitSegments, offsetSegments } from "./rangeWindowing";
import type { FinalSegment } from "./recordingCoordinator";

export const DEFAULT_SAMPLE_RATE = 16_000;
/** U4: minimum accumulated audio before a tick transcribes ("~10-15 s"), picked mid-range. */
const DEFAULT_WINDOW_MS = 12_000;
export const DEFAULT_OVERLAP_MS = 2_000;
const DEFAULT_TICK_INTERVAL_MS = 1_000;

/** Lives in `rangeWindowing.ts`; re-exported because the ranged post-hoc path is a second consumer (KTD7). */
export { commitSegments, offsetSegments } from "./rangeWindowing";

/**
 * `pcm.slice`, a genuine copy, not a `subarray()` view: this buffer is read across many ticks and
 * grows by allocating fresh arrays. `keepFromMs` is clamped to `[0, pcm.length]`; sub-sample rounding is not tracked.
 */
export function pruneBuffer(
  pcm: Float32Array,
  bufferStartMs: number,
  keepFromMs: number,
  sampleRate: number,
): { pcm: Float32Array; bufferStartMs: number } {
  if (keepFromMs <= bufferStartMs) {
    return { pcm, bufferStartMs };
  }

  const deltaMs = keepFromMs - bufferStartMs;
  const samplesToDrop = Math.min(
    pcm.length,
    Math.max(0, Math.floor((deltaMs / 1000) * sampleRate)),
  );

  return { pcm: pcm.slice(samplesToDrop), bufferStartMs: keepFromMs };
}

export interface LiveBlockDriverDeps {
  /** KTD-W3: production binds `{ language: 'de', task: 'transcribe' }`, the same call the import driver makes. */
  transcribe: (pcm: Float32Array, opts?: TranscribeOptions) => Promise<TranscriptSegment[]>;
  emitBlock: (block: FinalSegment) => void;
  sampleRate?: number;
  windowMs?: number;
  overlapMs?: number;
  tickIntervalMs?: number;
  setIntervalImpl?: (fn: () => void, ms: number) => number;
  clearIntervalImpl?: (id: number) => void;
  /** Hard cap on retained PCM (default `windowMs * 3`); see ADR-0009 for why overload drops audio instead of growing. */
  maxBufferMs?: number;
  /** A throwing `transcribe()` cycle is reported here and skipped, never an unhandled worker rejection; the next tick retries. */
  onError?: (error: unknown) => void;
}

/** Rolling-window live driver (KTD-W2); `#tick` documents the no-audio-loss guarantee. */
export class LiveBlockDriver {
  readonly #deps: LiveBlockDriverDeps;
  readonly #sampleRate: number;
  readonly #windowMs: number;
  readonly #overlapMs: number;
  readonly #tickIntervalMs: number;
  readonly #maxBufferMs: number;
  readonly #setInterval: (fn: () => void, ms: number) => number;
  readonly #clearInterval: (id: number) => void;

  #pendingPcm: Float32Array = new Float32Array(0);
  #pendingStartMs = 0;
  #committedUntilMs = 0;
  #transcribing = false;
  #inFlightTick: Promise<void> | null = null;
  #intervalId: number | null = null;
  #stopped = true;

  constructor(deps: LiveBlockDriverDeps) {
    this.#deps = deps;
    this.#sampleRate = deps.sampleRate ?? DEFAULT_SAMPLE_RATE;
    this.#windowMs = deps.windowMs ?? DEFAULT_WINDOW_MS;
    this.#overlapMs = deps.overlapMs ?? DEFAULT_OVERLAP_MS;
    this.#tickIntervalMs = deps.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS;
    this.#maxBufferMs = deps.maxBufferMs ?? this.#windowMs * 3;
    // `self.*`, not `window.*`: this runs in the transcription worker (U5), and bare `setInterval` flips to
    // `NodeJS.Timeout` once `@types/node` is on the program (tsconfig.test.json).
    this.#setInterval = deps.setIntervalImpl ?? ((fn, ms) => self.setInterval(fn, ms));
    this.#clearInterval = deps.clearIntervalImpl ?? ((id) => self.clearInterval(id));
  }

  start(): void {
    this.#pendingPcm = new Float32Array(0);
    this.#pendingStartMs = 0;
    this.#committedUntilMs = 0;
    this.#transcribing = false;
    this.#inFlightTick = null;
    this.#stopped = false;
    this.#intervalId = this.#setInterval(() => this.#tick(), this.#tickIntervalMs);
  }

  pushAudio(chunk: Float32Array): void {
    if (this.#stopped || chunk.length === 0) return;
    const merged = new Float32Array(this.#pendingPcm.length + chunk.length);
    merged.set(this.#pendingPcm, 0);
    merged.set(chunk, this.#pendingPcm.length);
    this.#pendingPcm = merged;
    // Bounded at the growth point: under RTF > 1 nothing commits to prune. Reassigning never mutates an in-flight `window` snapshot.
    this.#capPendingBuffer();
  }

  /** Keeps only the latest `#maxBufferMs`: the oldest buffered audio is dropped (no Gap marker is written) and advances the committed boundary past it, so the monotonic dedup invariant holds. */
  #capPendingBuffer(): void {
    const pendingMs = (this.#pendingPcm.length / this.#sampleRate) * 1000;
    if (pendingMs <= this.#maxBufferMs) return;
    const keepFromMs = this.#pendingStartMs + pendingMs - this.#maxBufferMs;
    const capped = pruneBuffer(
      this.#pendingPcm,
      this.#pendingStartMs,
      keepFromMs,
      this.#sampleRate,
    );
    this.#pendingPcm = capped.pcm;
    this.#pendingStartMs = capped.bufferStartMs;
    if (this.#committedUntilMs < this.#pendingStartMs)
      this.#committedUntilMs = this.#pendingStartMs;
  }

  /** Runs one FINAL flush tick (ignoring `windowMs`) so trailing audio is not discarded. Idempotent. */
  async stop(): Promise<void> {
    if (this.#stopped) return;

    if (this.#intervalId !== null) {
      this.#clearInterval(this.#intervalId);
      this.#intervalId = null;
    }
    if (this.#inFlightTick) {
      await this.#inFlightTick;
    }
    await this.#tick(true);

    this.#stopped = true;
  }

  /**
   * `final=true` (only from `stop()`) skips the `windowMs` minimum. A tick during an in-flight
   * transcribe returns at once (pile-skip under RTF > 1); audio accumulates, never dropped here.
   * No-audio-loss across the `await`: `window` is a SNAPSHOT of `#pendingPcm`; a concurrent `pushAudio`
   * reassigns `#pendingPcm` to a new array and never mutates it. Pruning must read the CURRENT
   * `#pendingPcm` and drop only samples before the new commit boundary, so appended audio survives.
   */
  async #tick(final = false): Promise<void> {
    if (this.#transcribing) return;

    const pendingMs = (this.#pendingPcm.length / this.#sampleRate) * 1000;
    if (!final && pendingMs < this.#windowMs) return;
    if (this.#pendingPcm.length === 0) return;

    this.#transcribing = true;
    const cycle = this.#runCycle();
    this.#inFlightTick = cycle;
    try {
      await cycle;
    } finally {
      this.#transcribing = false;
      this.#inFlightTick = null;
    }
  }

  async #runCycle(): Promise<void> {
    const window = this.#pendingPcm; // snapshot, see `#tick`
    const windowStartMs = this.#pendingStartMs;

    let local: TranscriptSegment[];
    try {
      local = await this.#deps.transcribe(window);
    } catch (error) {
      // No commit, no prune: the buffer stays bounded via the cap in `pushAudio`.
      this.#deps.onError?.(error);
      return;
    }
    const global = offsetSegments(local, windowStartMs);
    const { blocks, committedUntilMs } = commitSegments(global, this.#committedUntilMs);
    this.#committedUntilMs = committedUntilMs;
    for (const block of blocks) this.#deps.emitBlock(block);

    // Against the CURRENT buffer, never `window` (see `#tick`).
    const keepFromMs = Math.max(0, this.#committedUntilMs - this.#overlapMs);
    const pruned = pruneBuffer(
      this.#pendingPcm,
      this.#pendingStartMs,
      keepFromMs,
      this.#sampleRate,
    );
    this.#pendingPcm = pruned.pcm;
    this.#pendingStartMs = pruned.bufferStartMs;
  }
}
