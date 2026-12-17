/**
 * The diarization worker — composition root that wires the real models
 * behind `PyannoteWeSpeakerEngine` and exposes a tiny Comlink surface.
 * Post-hoc only: runs after stop/import, when there is no GPU contention
 * with live transcription (KTD15).
 *
 * The ranged surface is a trio, not one call: an async iterable does not
 * cross Comlink, so the accumulation lives in this worker's scope —
 * `beginRangedDiarization` resets it, `segmentAndEmbedRange` adds one
 * range's segments, `finishDiarization` clusters over all of them (KTD6).
 * The reset is explicit because this worker outlives a run: a second run
 * that inherited the first's embeddings would report the wrong speakers.
 *
 * Holds the two model integrations the rest of the diarization code stays
 * free of: **segmentation** (transformers.js on
 * `onnx-community/pyannote-segmentation-3.0`) and **embedding** (WeSpeaker
 * via onnxruntime-web directly — transformers.js has no embedding pipeline,
 * so its bytes come through `storage/ortModelCache.ts`).
 *
 * HARDWARE-MILESTONE flags (headless-unverifiable, validate on target GPU):
 *  1. transformers.js pyannote path works end-to-end; the
 *     `post_process_speaker_diarization` output shape is handled
 *     defensively but confirm at runtime.
 *  2. onnxruntime-web WASM asset paths resolve offline and same-origin (no
 *     `cdn.jsdelivr.net` in the network panel at diarization start).
 *  3. WeSpeaker runs on the WASM EP (WebGPU op coverage for ResNet34
 *     conv/bn is weaker — matches the app's WASM-fallback posture).
 */

import {
  AutoModelForAudioFrameClassification,
  AutoProcessor,
  type ProgressCallback,
} from "@huggingface/transformers";
import * as Comlink from "comlink";
// MUST stay `onnxruntime-web/webgpu` — the exact specifier transformers.js'
// `backends/onnx.js` imports. A bare `onnxruntime-web` resolves to a DIFFERENT
// entry (`dist/ort.bundle.min.mjs`) which is a second, complete ORT runtime
// with its own `env` singleton: the pin below would then miss transformers.js'
// env and leave it on its jsdelivr default (CSP-blocked in prod), while the
// bundler additionally emits that entry's hardwired
// `ort-wasm-simd-threaded.jsep.wasm` — 26.1 MB of never-fetched ballast, over
// Cloudflare Pages' 25 MiB per-file limit. Both entries export the identical
// surface (`InferenceSession`, `Tensor`, `env`) and register the identical
// backends (cpu/wasm/webgpu/webnn), so this costs nothing here.
import * as ort from "onnxruntime-web/webgpu";
import { buildHfResolveUrl } from "../storage/modelCache";
import { fetchOrtModelCached } from "../storage/ortModelCache";
import { pinOrtWasmToLocalAssets, resolveOrtNumThreads } from "../worker/model/ortWasmPaths";
import {
  createRangedDiarizer,
  type FinishDiarizationOptions,
  type RangedDiarizerOptions,
} from "./diarize";
import {
  type OrtSessionLike,
  type OrtTensorLike,
  WESPEAKER_MODEL_ID,
  WESPEAKER_MODEL_REVISION,
  WeSpeakerEmbedder,
} from "./embedding";
import { PyannoteWeSpeakerEngine } from "./pyannoteWeSpeakerEngine";
import { createRunTokenGate, type DiarizationRunToken } from "./runToken";
import {
  PYANNOTE_SEGMENTATION_MODEL_ID,
  PYANNOTE_SEGMENTATION_MODEL_REVISION,
  type RawSpeechRegion,
} from "./segmentation";
import type { SpeakerTimeline } from "./types";

// Privacy fix (see `ortWasmPaths.ts`'s header): the import above uses
// transformers.js' own specifier, so `ort.env.wasm` here IS the object its
// `backends/onnx.js` writes its jsdelivr default into — one shared singleton
// for both models in this worker. Pinning it once here covers both; read
// lazily on first session creation, so import order doesn't matter.
pinOrtWasmToLocalAssets(ort.env.wasm);

// Both models here are WASM-only (no WebGPU path — milestone 3 above), so
// `numThreads` on the shared `ort.env.wasm` singleton covers both. Set at
// module load, before either model's first session creation reads it.
// `self.crossOriginIsolated` reflects the real COOP/COEP headers, not a guess.
//
// CSP: with `numThreads` > 1, ORT spawns its pthread pool via `new
// Worker(new URL(import.meta.url), {type:"module"})`, and both possible
// origins for that (the pinned same-origin asset, or the `blob:` URL
// transformers.js rewrites it to before its own first session) are already
// allowed by `worker-src 'self' blob:` (`src/trust/csp.ts`). So no CSP
// change is needed for threads to work, only the isolation that unlocks
// `SharedArrayBuffer`.
ort.env.wasm.numThreads = resolveOrtNumThreads(
  self.crossOriginIsolated,
  navigator.hardwareConcurrency,
);

/** WeSpeaker ONNX file on the onnx-community mirror. */
const WESPEAKER_ONNX_PATH = "onnx/model.onnx";

/** The exact shapes this file calls on the loaded pyannote pieces — structural types, since transformers.js's own are looser. */
type PyannoteModelLike = (inputs: unknown) => Promise<{ logits: unknown }>;
interface PyannoteProcessorLike {
  (audio: Float32Array): Promise<unknown>;
  post_process_speaker_diarization(
    logits: unknown,
    numSamples: number,
  ): Array<Array<{ id: number; start: number; end: number; confidence: number }>>;
}

/** Scales a transformers.js file-download `progress_callback` (0..100 per file) to a 0..1 fraction. */
function toFileFraction(onFileProgress: (fraction: number) => void): ProgressCallback {
  return (info) => {
    if (
      "progress" in info &&
      typeof info.progress === "number" &&
      "file" in info &&
      String(info.file).endsWith(".onnx")
    ) {
      onFileProgress(Math.min(1, info.progress / 100));
    }
  };
}

const engine = new PyannoteWeSpeakerEngine({
  async loadSegmentation(onFileProgress) {
    const model = (await AutoModelForAudioFrameClassification.from_pretrained(
      PYANNOTE_SEGMENTATION_MODEL_ID,
      {
        progress_callback: toFileFraction(onFileProgress),
        revision: PYANNOTE_SEGMENTATION_MODEL_REVISION,
      },
    )) as unknown as PyannoteModelLike;
    const processor = (await AutoProcessor.from_pretrained(PYANNOTE_SEGMENTATION_MODEL_ID, {
      revision: PYANNOTE_SEGMENTATION_MODEL_REVISION,
    })) as unknown as PyannoteProcessorLike;

    // Called once PER 10 s WINDOW by `PyannoteSegmenter` (see segmentation.ts) —
    // so this must NOT feed the whole recording. `pcm` here is one window.
    return async (pcm: Float32Array): Promise<RawSpeechRegion[]> => {
      const inputs = await processor(pcm);
      const { logits } = await model(inputs);
      const result = processor.post_process_speaker_diarization(logits, pcm.length);
      // Single input → first (and only) batch entry; drop pyannote's local ids
      // (global speakers come from clustering, whisperX pattern).
      return (result[0] ?? []).map((region) => ({ start: region.start, end: region.end }));
    };
  },

  async loadEmbedder(onFileProgress) {
    const url = buildHfResolveUrl(
      WESPEAKER_MODEL_ID,
      WESPEAKER_ONNX_PATH,
      WESPEAKER_MODEL_REVISION,
    );
    // BYTES, not the URL: handing ORT a URL makes it fetch the file itself,
    // past transformers.js' Cache-Storage layer, breaking the Offline Promise
    // for this one model. See `ortModelCache.ts`.
    const modelBytes = await fetchOrtModelCached(url);
    const session = await ort.InferenceSession.create(modelBytes, { executionProviders: ["wasm"] });
    // ort's `InferenceSession.create` exposes no download-progress hook, so this
    // step is coarse: report complete once the session is ready.
    onFileProgress(1);
    const createTensor = (data: Float32Array, dims: number[]): OrtTensorLike =>
      new ort.Tensor("float32", data, dims) as unknown as OrtTensorLike;
    return new WeSpeakerEmbedder(session as unknown as OrtSessionLike, createTensor);
  },
});

export interface DiarizationWorkerApi {
  /** Loads both diarization models (reports combined 0..1 progress). Idempotent-ish: safe to call once before the first range. */
  initialize(onProgress: (fraction: number) => void): Promise<void>;
  /** Starts a ranged run, discarding whatever a previous run left behind, and returns that run's token. */
  beginRangedDiarization(options?: RangedDiarizerOptions): Promise<DiarizationRunToken>;
  /** Segments and embeds one range of the run `token` names, offsetting its segments by `rangeStartMs` onto the recording's clock. */
  segmentAndEmbedRange(
    token: DiarizationRunToken,
    pcm: Float32Array,
    rangeStartMs: number,
  ): Promise<void>;
  /** Clusters every range accumulated for the run `token` names and returns the speaker timeline (KTD6). */
  finishDiarization(
    token: DiarizationRunToken,
    options: FinishDiarizationOptions,
  ): Promise<SpeakerTimeline>;
}

/**
 * Enriches a caught error with the stage + the original name/message/stack, so
 * the reason survives Comlink's error serialization to the main thread (a bare
 * re-throw arrives as just a generic message). Load-bearing for diagnosing why
 * the model load or inference failed (e.g. a blocked fetch, a transformers.js
 * API mismatch, an ORT WASM path issue).
 */
function stageError(stage: string, error: unknown): Error {
  const e = error as { name?: string; message?: string; stack?: string } | undefined;
  const head = `diarization.${stage} failed: ${e?.name ?? "Error"}: ${e?.message ?? String(error)}`;
  const tail = e?.stack ? ` :: ${e.stack.split("\n").slice(0, 4).join(" | ")}` : "";
  return new Error(head + tail);
}

/**
 * The current ranged run's accumulation. Worker-scoped because the worker
 * outlives a run; replaced wholesale by `beginRangedDiarization`, never reused
 * across runs.
 */
let rangedRun = createRangedDiarizer(engine);

/** Which run `rangedRun` belongs to — see `runToken.ts` for the confusion this prevents. */
const runs = createRunTokenGate();

const api: DiarizationWorkerApi = {
  async initialize(onProgress) {
    try {
      await engine.load(onProgress);
    } catch (error) {
      throw stageError("initialize", error);
    }
  },
  async beginRangedDiarization(options) {
    rangedRun = createRangedDiarizer(engine, options);
    return runs.next();
  },
  async segmentAndEmbedRange(token, pcm, rangeStartMs) {
    runs.require(token, "segmentAndEmbedRange");
    try {
      await rangedRun.segmentAndEmbedRange(pcm, rangeStartMs);
    } catch (error) {
      throw stageError(`segmentAndEmbedRange(pcm=${pcm.length}, startMs=${rangeStartMs})`, error);
    }
  },
  async finishDiarization(token, options) {
    runs.require(token, "finishDiarization");
    try {
      return rangedRun.finish(options);
    } catch (error) {
      throw stageError("finishDiarization", error);
    }
  },
};

// Gives an escaped throw / unawaited rejection a diagnosable log line instead
// of a silent stall — each API method already wraps its own failures into a
// rejected RPC via stageError; these catch anything outside that path.
self.addEventListener("error", (event) => {
  // eslint-disable-next-line no-console
  console.error("[diarization.worker] uncaught error:", event.message ?? event);
});
self.addEventListener("unhandledrejection", (event) => {
  // eslint-disable-next-line no-console
  console.error("[diarization.worker] unhandled promise rejection:", event.reason);
});

Comlink.expose(api, self as unknown as Comlink.Endpoint);
