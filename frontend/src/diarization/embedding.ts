/** SD-1: names are read from the session, never hardcoded; a wrong one would make SD-3 skip diarization silently. */
import { computeFbank, type FbankConfig, WESPEAKER_FBANK } from "./features";

export const WESPEAKER_MODEL_ID = "onnx-community/wespeaker-voxceleb-resnet34-LM";

/** Immutable commit SHA (owner-supplied 2026-09-02); changing it makes every installation re-fetch the model once. */
export const WESPEAKER_MODEL_REVISION = "6a61a1833ff2583aabeba044f5c8221f00b67ceb";
export const WESPEAKER_EMBEDDING_DIM = 256;

export interface OrtTensorLike {
  data: Float32Array;
  dims: readonly number[];
}

export interface OrtSessionLike {
  readonly inputNames: readonly string[];
  readonly outputNames: readonly string[];
  run(feeds: Record<string, OrtTensorLike>): Promise<Record<string, OrtTensorLike>>;
}

export type CreateFloat32Tensor = (data: Float32Array, dims: number[]) => OrtTensorLike;

export interface EmbedderLike {
  embed(pcmSegment: Float32Array): Promise<Float32Array>;
  /** One model call for all segments (roadmap 1a); one embedding per input, in input order. */
  embedBatch(pcmSegments: readonly Float32Array[]): Promise<Float32Array[]>;
}

/** Batches zero-pad and the pooling has no length mask, so `diarize.ts` length-buckets (ADR-0008). A fixed batch=1 export fails loudly (SD-3), never silently. */
export class WeSpeakerEmbedder implements EmbedderLike {
  readonly #session: OrtSessionLike;
  readonly #createTensor: CreateFloat32Tensor;
  readonly #fbankConfig: FbankConfig;

  constructor(
    session: OrtSessionLike,
    createTensor: CreateFloat32Tensor,
    fbankConfig: FbankConfig = WESPEAKER_FBANK,
  ) {
    this.#session = session;
    this.#createTensor = createTensor;
    this.#fbankConfig = fbankConfig;
  }

  async embed(pcmSegment: Float32Array): Promise<Float32Array> {
    return (await this.embedBatch([pcmSegment]))[0];
  }

  async embedBatch(pcmSegments: readonly Float32Array[]): Promise<Float32Array[]> {
    if (pcmSegments.length === 0) return [];

    const numMelBins = this.#fbankConfig.numMelBins;
    // INDEPENDENT per-utterance CMN: batching shares only the model call, never statistics.
    const fbanks = pcmSegments.map((pcm) => computeFbank(pcm, this.#fbankConfig));
    // Sub-frame segments keep the zero embedding without touching the model.
    const out: Float32Array[] = fbanks.map(() => new Float32Array(WESPEAKER_EMBEDDING_DIM));
    const active = fbanks
      .map((fbank, index) => ({ fbank, index }))
      .filter((entry) => entry.fbank.numFrames > 0);
    if (active.length === 0) return out;

    const maxFrames = active.reduce((m, entry) => Math.max(m, entry.fbank.numFrames), 0);
    const batch = new Float32Array(active.length * maxFrames * numMelBins);
    active.forEach((entry, row) => {
      batch.set(entry.fbank.data, row * maxFrames * numMelBins);
    });

    const feats = this.#createTensor(batch, [active.length, maxFrames, numMelBins]);
    // The model's OWN declared names (file header); exactly one input and one output.
    const inputName = this.#session.inputNames[0];
    const outputName = this.#session.outputNames[0];
    const output = await this.#session.run({ [inputName]: feats });
    const embs = output[outputName];
    if (!embs) throw new Error(`WeSpeakerEmbedder: model output has no '${outputName}' tensor`);
    // Copy rows out: the session-owned buffer may be reused on the next run.
    const dim = embs.data.length / active.length;
    active.forEach((entry, row) => {
      out[entry.index] = new Float32Array(embs.data.subarray(row * dim, (row + 1) * dim));
    });
    return out;
  }
}
