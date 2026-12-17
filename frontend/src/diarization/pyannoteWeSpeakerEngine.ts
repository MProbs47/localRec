/** The concrete `DiarizationEngine` (KTD1, KTD15, ADR-0008); loaders are injected so it is testable without models. */
import type { DiarizationEngine, LocalSpeechSegment } from "./DiarizationEngine";
import type { EmbedderLike } from "./embedding";
import { PyannoteSegmenter, type RunSegmentation } from "./segmentation";

export interface DiarizationModelLoaders {
  loadSegmentation(onFileProgress: (fraction: number) => void): Promise<RunSegmentation>;
  loadEmbedder(onFileProgress: (fraction: number) => void): Promise<EmbedderLike>;
}

export class PyannoteWeSpeakerEngine implements DiarizationEngine {
  readonly #loaders: DiarizationModelLoaders;
  #segmenter: PyannoteSegmenter | null = null;
  #embedder: EmbedderLike | null = null;

  constructor(loaders: DiarizationModelLoaders) {
    this.#loaders = loaders;
  }

  /** Combined progress is monotonic, the two models weighted equally; segmentation loads first. */
  async load(onProgress: (fraction: number) => void): Promise<void> {
    let segFraction = 0;
    let embFraction = 0;
    let highWater = 0;
    const report = () => {
      highWater = Math.max(highWater, (segFraction + embFraction) / 2);
      onProgress(Math.min(1, highWater));
    };

    const run = await this.#loaders.loadSegmentation((f) => {
      segFraction = f;
      report();
    });
    this.#segmenter = new PyannoteSegmenter(run);

    this.#embedder = await this.#loaders.loadEmbedder((f) => {
      embFraction = f;
      report();
    });

    onProgress(1);
  }

  async segment(pcm: Float32Array): Promise<LocalSpeechSegment[]> {
    return this.#requireSegmenter().segment(pcm);
  }

  async embed(pcmSegment: Float32Array): Promise<Float32Array> {
    return this.#requireEmbedder().embed(pcmSegment);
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
      throw new Error("PyannoteWeSpeakerEngine: load() must complete before embed()");
    return this.#embedder;
  }
}
