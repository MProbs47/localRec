/**
 * Worker entry point. Holds the loaded `WhisperEngine`, exposes a lean
 * control surface (`initialize`/`start`/`feedAudio`/`stop`/`transcribeFile`)
 * over Comlink, and posts finalized transcript blocks via raw `postMessage`.
 *
 * Two transport mechanisms coexist safely on one worker endpoint: Comlink's
 * own message listener only reacts to messages carrying its own `id`/`type`
 * envelope and silently ignores anything else, so a raw-`postMessage`d
 * `TranscriptMessage` never gets intercepted or misparsed by Comlink, and
 * vice versa.
 *
 * Type note: this file needs `postMessage`/`self` typed for a
 * `DedicatedWorkerGlobalScope`, but the rest of `src/**` type-checks against
 * the "DOM" lib, and "DOM"/"WebWorker" declare conflicting globals (e.g.
 * `self`) that cannot both be in one `lib` array. `WorkerScope` below is a
 * narrow local view of exactly the raw-postMessage API this file uses,
 * cast once; `Comlink.expose()` gets its own separate cast to
 * `Comlink.Endpoint` so the two `postMessage` shapes never fight each other.
 */

import { env } from "@huggingface/transformers";
import * as Comlink from "comlink";
import { LiveBlockDriver } from "../session/liveBlockDriver";
import { pinOrtWasmToLocalAssets } from "./model/ortWasmPaths";
import type {
  LoadProgressCallback,
  TranscriptionEngine,
  TranscriptSegment,
} from "./model/transcriptionEngine";
import { WhisperEngine } from "./model/whisperEngine";

// S1 privacy fix: transformers.js' onnx.js backend defaults `wasmPaths` to a
// cdn.jsdelivr.net URL at import time (see `ortWasmPaths.ts`'s header). Pin it
// to the local Vite-bundled asset before the engine below ever creates an ORT
// session — `wasmPaths` is read lazily, so this wins regardless of import
// ordering relative to transformers.js' own module-level default assignment.
// `env.backends.onnx` is typed as `Partial<Env>` (so `.wasm` types as possibly
// `undefined`), but the real singleton always populates it — the `!` reflects
// that typing artifact, not a runtime possibility.
pinOrtWasmToLocalAssets(env.backends.onnx.wasm!);

// Deliberately pinned to ONE thread, unlike `diarization.worker.ts` (KTD4):
// `WhisperEngine` always runs `device: 'webgpu'`, and the pinned WASM binary
// is only the JSEP/asyncify shell that WebGPU execution runs inside (KTD10),
// not a CPU compute backend this worker dispatches ops to. ort does NOT
// leave an unset `numThreads` alone — once cross-origin isolated (KTD4), it
// defaults to `min(4, ceil(hardwareConcurrency/2))` instead of 1, an
// unmeasured thread-count change on the app's core WebGPU path. Pinning 1
// keeps this worker's behavior unchanged; raising it is a separate decision.
env.backends.onnx.wasm!.numThreads = 1;

/**
 * The one message shape this worker posts to the main thread: a finalized
 * transcript block with its global `[startMs, endMs)` range. There is no
 * `interim` variant (KTD-W2); every block the live
 * driver or file import produces is already final.
 */
export type TranscriptMessage = { type: "final"; text: string; startMs: number; endMs: number };

interface WorkerScope {
  postMessage(message: TranscriptMessage): void;
}

const workerScope = self as unknown as WorkerScope;

export interface WorkerApi {
  /** Loads the model and runs warm-up. Rejects if either step fails. */
  initialize(onProgress: LoadProgressCallback): Promise<void>;
  /** Begins a new live pseudo-live block session (`LiveBlockDriver`). No-op if one is already running. `language` is a Whisper code (see `TranscribeOptions.language` for the legacy `'auto'` caveat); omitted → the engine's default. */
  start(language?: string): void;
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
   * object below). No-op if none is running.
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
    language?: string,
  ): Promise<TranscriptSegment[]>;
}

// dtype is the engine's default (fp16 encoder + q4f16 decoder — see
// `DTYPE_CONFIG` in whisperEngine.ts).
const engine: TranscriptionEngine = new WhisperEngine();
let liveDriver: LiveBlockDriver | null = null;

const api: WorkerApi = {
  async initialize(onProgress) {
    await engine.load(onProgress);
    await engine.warmup();
  },

  start(language) {
    if (liveDriver) return; // idempotent
    liveDriver = new LiveBlockDriver({
      transcribe: (pcm) =>
        engine.transcribe(pcm, { language: language ?? "de", task: "transcribe" }),
      emitBlock: (block) =>
        workerScope.postMessage({
          type: "final",
          text: block.text,
          startMs: block.startMs,
          endMs: block.endMs,
        }),
      // A live transcribe failure is surfaced here instead of vanishing as an
      // unhandled rejection. The driver keeps ticking (next window retries).
      onError: (error) => {
        // eslint-disable-next-line no-console
        console.error(
          "[transcription.worker] live transcribe cycle failed — skipping this window:",
          error,
        );
      },
    });
    liveDriver.start();
  },

  feedAudio(chunk) {
    liveDriver?.pushAudio(chunk);
  },

  /**
   * Ordering guarantee that makes the trailing live block reach the main
   * thread before this resolves: `driver.stop()` runs one final flush tick
   * before its own promise resolves, and that flush's `emitBlock` posts the
   * trailing `final` message via raw `postMessage` strictly before Comlink
   * posts this `stop()` call's own resolution message. So the caller's
   * `final` handler always runs before `await workerApi.stop()` resolves.
   */
  async stop() {
    const driver = liveDriver;
    if (!driver) return;
    liveDriver = null;
    await driver.stop();
  },

  /**
   * Runs the engine directly (whole-file long-form transcription) — not
   * through the live driver. `onProgress` is forwarded as-is; see
   * `WhisperEngine.transcribe`'s own doc comment for why it can only ever
   * report a best-effort 0-then-1, not real mid-call fractions.
   */
  async transcribeFile(pcm, onProgress, language) {
    return await engine.transcribe(pcm, {
      language: language ?? "de",
      task: "transcribe",
      onProgress,
    });
  },
};

// A crash anywhere in the worker otherwise vanishes with no trace and stalls
// the pipeline; these give it a diagnosable log line instead of silence. No
// Comlink RPC timeout: `initialize`/`transcribeFile` are legitimately long,
// so a blanket timeout would abort valid work.
self.addEventListener("error", (event) => {
  // eslint-disable-next-line no-console
  console.error("[transcription.worker] uncaught error:", event.message ?? event);
});
self.addEventListener("unhandledrejection", (event) => {
  // eslint-disable-next-line no-console
  console.error("[transcription.worker] unhandled promise rejection:", event.reason);
});

Comlink.expose(api, self as unknown as Comlink.Endpoint);
