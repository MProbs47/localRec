/** ADR-0008. Comlink ignores messages without its envelope, so raw `postMessage` coexists. "DOM" and "WebWorker" libs conflict on `self`, hence the narrow `WorkerScope` cast. */

import { env } from "@huggingface/transformers";
import * as Comlink from "comlink";
import { LiveBlockDriver } from "../session/liveBlockDriver";
import { type DiagnosticMessage, diagnosticMessage } from "./model/diagnosticMessage";
import { pinOrtWasmToLocalAssets } from "./model/ortWasmPaths";
import type { TranscriptionEngine } from "./model/transcriptionEngine";
import { DEFAULT_LANGUAGE } from "./model/transcriptionLanguage";
import type { TranscriptMessage, WorkerApi } from "./model/transcriptionWorkerApi";
import { WhisperEngine } from "./model/whisperEngine";

// S1 privacy fix (see `ortWasmPaths.ts`): pin before any ORT session; the `!` is a typing artifact.
pinOrtWasmToLocalAssets(env.backends.onnx.wasm!);

// ONE thread (KTD4, KTD10): isolated ort defaults an unset `numThreads` to up to 4, an unmeasured change on the WebGPU path.
env.backends.onnx.wasm!.numThreads = 1;

interface WorkerScope {
  postMessage(message: TranscriptMessage | DiagnosticMessage): void;
}

const workerScope = self as unknown as WorkerScope;

const engine: TranscriptionEngine = new WhisperEngine();
let liveDriver: LiveBlockDriver | null = null;

const api: WorkerApi = {
  async initialize(onProgress) {
    await engine.load(onProgress);
    await engine.warmup();
  },

  start(language) {
    if (liveDriver) return;
    liveDriver = new LiveBlockDriver({
      transcribe: (pcm) => engine.transcribe(pcm, { language: language ?? DEFAULT_LANGUAGE }),
      emitBlock: (block) =>
        workerScope.postMessage({
          type: "final",
          text: block.text,
          startMs: block.startMs,
          endMs: block.endMs,
        }),
      // The driver keeps ticking; the next window retries.
      onError: (error) => {
        workerScope.postMessage(diagnosticMessage("LIVE_WINDOW_SKIPPED", error));
      },
    });
    liveDriver.start();
  },

  feedAudio(chunk) {
    liveDriver?.pushAudio(chunk);
  },

  // Ordering: the flush in `driver.stop()` posts the trailing `final` before Comlink posts this resolution.
  async stop() {
    const driver = liveDriver;
    if (!driver) return;
    liveDriver = null;
    await driver.stop();
  },

  // Not through the live driver; `onProgress` is best-effort 0-then-1 (see `WhisperEngine.transcribe`).
  async transcribeFile(pcm, onProgress, language) {
    return await engine.transcribe(pcm, {
      language: language ?? DEFAULT_LANGUAGE,
      onProgress,
    });
  },
};

// No Comlink RPC timeout: `initialize`/`transcribeFile` are legitimately long.
self.addEventListener("error", (event) => {
  self.postMessage(diagnosticMessage("TRANSCRIPTION_WORKER_ERROR", event.message));
});
self.addEventListener("unhandledrejection", (event) => {
  self.postMessage(diagnosticMessage("TRANSCRIPTION_WORKER_REJECTION", event.reason));
});

Comlink.expose(api, self as unknown as Comlink.Endpoint);
