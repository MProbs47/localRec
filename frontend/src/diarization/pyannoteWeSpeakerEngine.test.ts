import { describe, expect, it } from "vitest";
import type { EmbedderLike } from "./embedding";
import { type DiarizationModelLoaders, PyannoteWeSpeakerEngine } from "./pyannoteWeSpeakerEngine";

const fakeEmbedder: EmbedderLike = {
  async embedBatch(segments) {
    return segments.map(() => new Float32Array([1, 0]));
  },
};

function fakeLoaders(overrides: Partial<DiarizationModelLoaders> = {}): DiarizationModelLoaders {
  return {
    async loadSegmentation() {
      return async () => [{ start: 0, end: 1 }];
    },
    async loadEmbedder() {
      return fakeEmbedder;
    },
    ...overrides,
  };
}

describe("PyannoteWeSpeakerEngine", () => {
  it("segment() maps the loaded runner output; embedBatch() delegates to the embedder", async () => {
    const engine = new PyannoteWeSpeakerEngine(fakeLoaders());
    await engine.load();

    expect(await engine.segment(new Float32Array(16000))).toEqual([{ startMs: 0, endMs: 1000 }]);
    expect(await engine.embedBatch([new Float32Array(16000), new Float32Array(16000)])).toEqual([
      new Float32Array([1, 0]),
      new Float32Array([1, 0]),
    ]);
  });

  it("throws if used before load() completes", async () => {
    const engine = new PyannoteWeSpeakerEngine(fakeLoaders());
    await expect(engine.segment(new Float32Array(1))).rejects.toThrow(/load\(\) must complete/);
    await expect(engine.embedBatch([new Float32Array(1)])).rejects.toThrow(
      /load\(\) must complete/,
    );
  });

  it("dispose() releases the models (subsequent use throws)", async () => {
    const engine = new PyannoteWeSpeakerEngine(fakeLoaders());
    await engine.load();
    engine.dispose();
    await expect(engine.segment(new Float32Array(1))).rejects.toThrow();
  });
});
