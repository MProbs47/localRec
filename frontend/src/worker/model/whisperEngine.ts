/** KTD1, ADR-0008. KTD-W4 guards: (a) q8 DECODER on WebGPU gives garbage (#1317); (b) `chunk_length_s` <= 29, at 30 chunking breaks (#1358). */
import {
  type AutomaticSpeechRecognitionOutput,
  type DataType,
  type ProgressCallback,
  pipeline,
} from "@huggingface/transformers";
import { createProgressAggregator } from "./progress";
import type {
  LoadProgressCallback,
  TranscribeOptions,
  TranscriptionEngine,
  TranscriptSegment,
} from "./transcriptionEngine";

const MODEL_ID = "onnx-community/whisper-large-v3-turbo";

/** Immutable commit SHA (owner-supplied 2026-09-02); changing it makes every installation re-fetch ~1.5 GB once. */
export const WHISPER_MODEL_REVISION = "360ebcde2559d60bb474678be3c1de9ef347d01a";

/** KTD-W4(b): MUST stay <= 29. A safe ceiling, not a tuned quality value. */
export const MAX_CHUNK_LENGTH_S = 29;

const STRIDE_LENGTH_S = 5;

/** KTD-W4(c), ADR-0008. KEYS must be the ONNX session names: wrong keys silently fall back to multi-GB fp32 weights that blow the ArrayBuffer allocation. */
export const DTYPE_CONFIG = { encoder_model: "fp16", decoder_model_merged: "q4f16" } as const;

/** KTD-W4(a): guard so editing `DTYPE_CONFIG` cannot silently reintroduce a q8 decoder. */
const BANNED_DECODER_DTYPE = "q8";

/** The two plain `.onnx` graphs downloaded (`encoder_model_fp16`, `decoder_model_merged_q4f16`), not `.onnx_data` shards. Progress is cosmetic and never gates load. */
const WHISPER_MODEL_FILE_COUNT = 2;

/** 1 s of silence, just to force WebGPU kernel compilation (R20 analog). */
const WARMUP_PCM = new Float32Array(16000);

interface AsrCallOptions {
  chunk_length_s: number;
  stride_length_s: number;
  return_timestamps: true;
  /** `null` = `'auto'`; CAUTION: no language detection exists, `null` falls back to `<|en|>` and effectively translates non-English speech. */
  language: string | null;
  task: "transcribe" | "translate";
}

export interface AsrPipelineLike {
  (pcm: Float32Array, options: AsrCallOptions): Promise<AutomaticSpeechRecognitionOutput>;
  dispose(): Promise<void>;
}

type DtypeConfig = Record<string, DataType>;

interface CreatePipelineOptions {
  device: "webgpu";
  dtype: DtypeConfig;
  progress_callback: ProgressCallback;
  revision: string;
}

export type CreateAsrPipeline = (
  modelId: string,
  options: CreatePipelineOptions,
) => Promise<AsrPipelineLike>;

// The one cast: `pipeline()` returns a union over every task; narrow it to what is used.
function asAsrPipeline(instance: unknown): AsrPipelineLike {
  return instance as AsrPipelineLike;
}

const defaultCreatePipeline: CreateAsrPipeline = async (modelId, options) =>
  asAsrPipeline(await pipeline("automatic-speech-recognition", modelId, options));

function assertSafeDecoderDtype(dtype: DtypeConfig): void {
  if (dtype.decoder_model_merged === BANNED_DECODER_DTYPE) {
    throw new Error(
      `WhisperEngine: decoder dtype '${BANNED_DECODER_DTYPE}' is banned on WebGPU ` +
        "(produces garbage output, transformers.js issue #1317)",
    );
  }
}

export class WhisperEngine implements TranscriptionEngine {
  #createPipeline: CreateAsrPipeline;
  #dtype: DtypeConfig;
  #asr: AsrPipelineLike | null = null;

  /** `dtype` defaults to `DTYPE_CONFIG`; the engine stays dtype-agnostic so unit tests stay pure. */
  constructor(options?: { createPipeline?: CreateAsrPipeline; dtype?: DtypeConfig }) {
    this.#createPipeline = options?.createPipeline ?? defaultCreatePipeline;
    this.#dtype = options?.dtype ?? DTYPE_CONFIG;
  }

  async load(onProgress: LoadProgressCallback): Promise<void> {
    assertSafeDecoderDtype(this.#dtype);

    // `.onnx` matcher: the default `.onnx_data` matcher would keep the bar at 0 for the whole download.
    const reportProgress = createProgressAggregator(WHISPER_MODEL_FILE_COUNT, onProgress, (file) =>
      file.endsWith(".onnx"),
    );
    const progress_callback: ProgressCallback = (info) => {
      // Other event kinds ('ready', 'initiate') carry no byte progress.
      if ("file" in info && "loaded" in info && "total" in info) {
        reportProgress({
          status: info.status,
          file: info.file,
          loaded: info.loaded,
          total: info.total,
        });
      }
    };

    this.#asr = await this.#createPipeline(MODEL_ID, {
      device: "webgpu",
      dtype: this.#dtype,
      progress_callback,
      revision: WHISPER_MODEL_REVISION,
    });
  }

  async warmup(): Promise<void> {
    const asr = this.#requirePipeline("warmup");
    await asr(WARMUP_PCM, {
      chunk_length_s: this.#safeChunkLengthS(),
      stride_length_s: STRIDE_LENGTH_S,
      return_timestamps: true,
      language: "de",
      task: "transcribe",
    });
  }

  async transcribe(pcm: Float32Array, opts?: TranscribeOptions): Promise<TranscriptSegment[]> {
    // Before the pipeline is touched: callers may probe with an empty buffer before `load()`.
    if (pcm.length === 0) return [];

    // Pre-call abort is all that is possible: one opaque `await`, no mid-flight cancellation in transformers.js 4.2.0.
    if (opts?.signal?.aborted) return [];

    const asr = this.#requirePipeline("transcribe");

    // Progress is 0 before and 1 after: no per-chunk hook exists in 4.2.0, and a fake mid tick would lie.
    // 'auto' → null is NOT language detection (see `AsrCallOptions`); hence App.tsx defaults to 'de'.
    const language = opts?.language ?? "de";
    opts?.onProgress?.(0);
    const out = await asr(pcm, {
      chunk_length_s: this.#safeChunkLengthS(),
      stride_length_s: STRIDE_LENGTH_S,
      return_timestamps: true,
      language: language === "auto" ? null : language,
      task: opts?.task ?? "transcribe",
    });
    opts?.onProgress?.(1);

    return mapOutputToSegments(out);
  }

  dispose(): void {
    void this.#asr?.dispose();
    this.#asr = null;
  }

  #requirePipeline(caller: string): AsrPipelineLike {
    if (!this.#asr) throw new Error(`WhisperEngine: load() must complete before ${caller}()`);
    return this.#asr;
  }

  /** Clamp: an edit of `MAX_CHUNK_LENGTH_S` past 29 (issue #1358) must never reach the pipeline. */
  #safeChunkLengthS(): number {
    return Math.min(MAX_CHUNK_LENGTH_S, 29);
  }
}

/**
 * No chunks: one `[0, 0]` fallback segment for non-blank text, else `[]`. Timestamps are forced
 * monotonic; blank chunks are dropped but still count towards that tracking.
 */
function mapOutputToSegments(out: AutomaticSpeechRecognitionOutput): TranscriptSegment[] {
  const chunks = out.chunks;
  if (!chunks || chunks.length === 0) {
    const text = out.text.trim();
    if (!text) return [];
    return [{ text, startMs: 0, endMs: 0 }];
  }

  const segments: TranscriptSegment[] = [];
  let previousStartMs = 0;

  for (const chunk of chunks) {
    const [startS, endSRaw] = chunk.timestamp;
    // Whisper quirk: the last chunk's end can be `null`; use its start, never NaN.
    const endS = endSRaw ?? startS;

    let startMs = Math.round(startS * 1000);
    let endMs = Math.round(endS * 1000);

    startMs = Math.max(startMs, previousStartMs);
    endMs = Math.max(endMs, startMs);
    previousStartMs = startMs;

    const text = chunk.text.trim();
    if (!text) continue;

    segments.push({ text, startMs, endMs });
  }

  return segments;
}
