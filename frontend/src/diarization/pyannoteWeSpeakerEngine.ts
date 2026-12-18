/** The concrete `DiarizationEngine` (KTD1, KTD15, ADR-0008); loaders are injected so it is testable without models. */
import type { DiarizationEngine, LocalSpeechSegment } from "./DiarizationEngine";
import type { EmbedderLike } from "./embedding";
import { PyannoteSegmenter, type RunSegmentation } from "./segmentation";

export interface DiarizationModelLoaders {
  loadSegmentation(): Promise<RunSegmentation>;
  loadEmbedder(): Promise<EmbedderLike>;
}

export class PyannoteWeSpeakerEngine implements DiarizationEngine {
  readonly #loaders: DiarizationModelLoaders;
  #segmenter: PyannoteSegmenter | null = null;
  #embedder: EmbedderLike | null = null;

  constructor(loaders: DiarizationModelLoaders) {
    this.#loaders = loaders;
  }

  async load(): Promise<void> {
    this.#segmenter = new PyannoteSegmenter(await this.#loaders.loadSegmentation());
    this.#embedder = await this.#loaders.loadEmbedder();
  }

  async segment(pcm: Float32Array): Promise<LocalSpeechSegment[]> {
    return this.#requireSegmenter().segment(pcm);
  }

  async embedBatch(pcmSegments: readonly Float32Array[]): Promise<Float32Array[]> {
    return this.#requireEmbedder().embedBatch(pcmSegments);
  }

  dispose(): void {
    this.#segmenter = null;
    this.#embedder = null;
  }

  #requireSegmenter(): PyannoteSegmenter {
    if (!this.#segmenter)
      throw new Error("PyannoteWeSpeakerEngine: load() must complete before segment()");
    return this.#segmenter;
  }

  #requireEmbedder(): EmbedderLike {
    if (!this.#embedder)
      throw new Error("PyannoteWeSpeakerEngine: load() must complete before embedBatch()");
    return this.#embedder;
  }
}
