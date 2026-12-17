/**
 * Composition root of the post-hoc diarization worker (KTD15, KTD6, ADR-0008). The ranged surface is a
 * trio because an async iterable does not cross Comlink: the accumulation lives here and is reset
 * explicitly by `beginRangedDiarization`, since the worker outlives a run.
 *
 * Hardware-milestone, unverifiable headless: the pyannote path end to end, same-origin ORT WASM paths
 * offline, WeSpeaker on the WASM EP.
 */

import {
  AutoModelForAudioFrameClassification,
  AutoProcessor,
  type ProgressCallback,
} from "@huggingface/transformers";
import * as Comlink from "comlink";
// MUST stay `onnxruntime-web/webgpu`, transformers.js' own specifier: a bare import is a second ORT
// runtime with its own `env`, so the pin below would miss it (see ADR-0008).
import * as ort from "onnxruntime-web/webgpu";
import { buildHfResolveUrl } from "../storage/modelCache";
import { fetchOrtModelCached } from "../storage/ortModelCache";
import { diagnosticMessage } from "../worker/model/diagnosticMessage";
import { pinOrtWasmToLocalAssets, resolveOrtNumThreads } from "../worker/model/ortWasmPaths";
import type { DiarizationWorkerApi } from "./diarizationWorkerApi";
import { createRangedDiarizer } from "./diarize";
import {
  type OrtSessionLike,
  type OrtTensorLike,
  WESPEAKER_MODEL_ID,
  WESPEAKER_MODEL_REVISION,
  WeSpeakerEmbedder,
} from "./embedding";
import { PyannoteWeSpeakerEngine } from "./pyannoteWeSpeakerEngine";
import { createRunTokenGate } from "./runToken";
import {
  PYANNOTE_SEGMENTATION_MODEL_ID,
  PYANNOTE_SEGMENTATION_MODEL_REVISION,
  type RawSpeechRegion,
} from "./segmentation";

// Privacy fix (see `ortWasmPaths.ts`): one shared `ort.env.wasm` singleton covers both models.
pinOrtWasmToLocalAssets(ort.env.wasm);

// Set at module load, before either model's first session reads it; both models are WASM-only.
// The pthread pool's worker origins are already allowed by `worker-src 'self' blob:`
// (`src/trust/csp.ts`), so no CSP change: threads need only the isolation behind `SharedArrayBuffer`.
ort.env.wasm.numThreads = resolveOrtNumThreads(
  self.crossOriginIsolated,
  navigator.hardwareConcurrency,
);

const WESPEAKER_ONNX_PATH = "onnx/model.onnx";

/** Structural types: transformers.js's own are looser. */
type PyannoteModelLike = (inputs: unknown) => Promise<{ logits: unknown }>;
interface PyannoteProcessorLike {
  (audio: Float32Array): Promise<unknown>;
  post_process_speaker_diarization(
    logits: unknown,
    numSamples: number,
  ): Array<Array<{ id: number; start: number; end: number; confidence: number }>>;
}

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

    // Called once PER 10 s WINDOW (segmentation.ts): never feed the whole recording.
    return async (pcm: Float32Array): Promise<RawSpeechRegion[]> => {
      const inputs = await processor(pcm);
      const { logits } = await model(inputs);
      const result = processor.post_process_speaker_diarization(logits, pcm.length);
      // Drop pyannote's local ids; global speakers come from clustering.
      return (result[0] ?? []).map((region) => ({ start: region.start, end: region.end }));
    };
  },

  async loadEmbedder(onFileProgress) {
    const url = buildHfResolveUrl(
      WESPEAKER_MODEL_ID,
      WESPEAKER_ONNX_PATH,
      WESPEAKER_MODEL_REVISION,
    );
    // BYTES, not the URL: ORT would fetch it past the Cache-Storage layer and break the Offline Promise.
    const modelBytes = await fetchOrtModelCached(url, {
      // The code and the error only — the warning's message holds the model URL.
      warn: (_message, error, code) => self.postMessage(diagnosticMessage(code, error)),
    });
    const session = await ort.InferenceSession.create(modelBytes, { executionProviders: ["wasm"] });
    // `InferenceSession.create` has no progress hook: report complete once ready.
    onFileProgress(1);
    const createTensor = (data: Float32Array, dims: number[]): OrtTensorLike =>
      new ort.Tensor("float32", data, dims) as unknown as OrtTensorLike;
    return new WeSpeakerEmbedder(session as unknown as OrtSessionLike, createTensor);
  },
});

/** Load-bearing: name/message/stack are put in the message because a bare re-throw arrives generic over Comlink. */
function stageError(stage: string, error: unknown): Error {
  const e = error as { name?: string; message?: string; stack?: string } | undefined;
  const head = `diarization.${stage} failed: ${e?.name ?? "Error"}: ${e?.message ?? String(error)}`;
  const tail = e?.stack ? ` :: ${e.stack.split("\n").slice(0, 4).join(" | ")}` : "";
  return new Error(head + tail);
}

// Replaced wholesale by `beginRangedDiarization`, never reused across runs.
const postSpeakerPassStats = (detail: string) =>
  self.postMessage(diagnosticMessage("SPEAKER_PASS_STATS", detail));
let rangedRun = createRangedDiarizer(engine, {}, postSpeakerPassStats);

// Which run `rangedRun` belongs to (see `runToken.ts`).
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
    rangedRun = createRangedDiarizer(engine, options, postSpeakerPassStats);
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

// Catches what escapes `stageError`'s path, instead of a silent stall.
self.addEventListener("error", (event) => {
  self.postMessage(diagnosticMessage("DIARIZATION_WORKER_ERROR", event.message));
});
self.addEventListener("unhandledrejection", (event) => {
  self.postMessage(diagnosticMessage("DIARIZATION_WORKER_REJECTION", event.reason));
});

Comlink.expose(api, self as unknown as Comlink.Endpoint);
