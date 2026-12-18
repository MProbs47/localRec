/** The transcription worker's contract, kept apart from the entry file so callers need not import the entry. */
import type { LoadProgressCallback, TranscriptSegment } from "./transcriptionEngine";
import type { TranscriptionLanguage } from "./transcriptionLanguage";

/**
 * The one message shape the transcription worker posts to the main thread: a finalized
 * transcript block with its global `[startMs, endMs)` range. There is no
 * `interim` variant (KTD-W2); every block the live
 * driver or file import produces is already final.
 */
export type TranscriptMessage = { type: "final"; text: string; startMs: number; endMs: number };

export interface WorkerApi {
  /** Loads the model and runs warm-up. Rejects if either step fails. */
  initialize(onProgress: LoadProgressCallback): Promise<void>;
  /** Begins a new live pseudo-live block session (`LiveBlockDriver`). No-op if one is already running. Omitted `language` → `DEFAULT_LANGUAGE`. */
  start(language?: TranscriptionLanguage): void;
  /**
   * Pushes one windowed chunk of 16 kHz mono PCM audio (from the main
   * thread's ring-buffer read loop, see `App.tsx`) into the active live
   * driver. Silently dropped if no session is running (e.g. a late chunk
   * arriving just after `stop()`).
   */
  feedAudio(chunk: Float32Array): void;
  /**
   * Ends the current live session: stops the driver's tick scheduler and
   * runs its final flush (see the ordering note on `stop` in the `api`
   * object of `transcription.worker.ts`). No-op if none is running.
   */
  stop(): Promise<void>;
  /**
   * Whole-file batch transcription for the import path (KTD-W3) — runs the
   * engine directly on the ENTIRE decoded file in one call (NOT through the
   * live driver's rolling window), relying on transformers.js' own built-in
   * long-form chunking. Returns every segment (global timestamps) to the
   * main thread, where `importPipeline.ts` routes each one to the
   * `RecordingCoordinator`/on-screen store (KTD16, shared output pipeline).
   */
  transcribeFile(
    pcm: Float32Array,
    onProgress?: (fraction: number) => void,
    language?: TranscriptionLanguage,
  ): Promise<TranscriptSegment[]>;
}
