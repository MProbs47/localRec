import { describe, expect, it } from "vitest";
import type {
  TranscribeOptions,
  TranscriptionEngine,
  TranscriptSegment,
} from "./transcriptionEngine";

// Real WebGPU load, warm-up and quality of `WhisperEngine` are a manual hardware milestone (U1, U8);
// no test here stands in for it.

/** No Whisper imports: that this compiles against the interface IS the proof of KTD1 (a model swap stays local). */
class FakeTranscriptionEngine implements TranscriptionEngine {
  loaded = false;
  warmedUp = false;
  disposed = false;

  #cannedSegments: TranscriptSegment[];

  constructor(cannedSegments: TranscriptSegment[] = []) {
    this.#cannedSegments = cannedSegments;
  }

  async load(onProgress: (fraction: number) => void): Promise<void> {
    onProgress(0);
    onProgress(0.5);
    onProgress(1);
    this.loaded = true;
  }

  async warmup(): Promise<void> {
    if (!this.loaded) throw new Error("FakeTranscriptionEngine: warmup() before load()");
    this.warmedUp = true;
  }

  async transcribe(pcm: Float32Array, _opts?: TranscribeOptions): Promise<TranscriptSegment[]> {
    if (!this.warmedUp) throw new Error("FakeTranscriptionEngine: transcribe() before warmup()");
    if (pcm.length === 0) return [];
    return this.#cannedSegments;
  }

  dispose(): void {
    this.disposed = true;
  }
}

const LANG = { language: "de" } as const;

describe("TranscriptionEngine (KTD1: implementation-agnostic contract, KTD-W3: one call for both drivers)", () => {
  it("drives a Whisper-free fake engine through the full lifecycle with the expected state transitions", async () => {
    const canned: TranscriptSegment[] = [
      { text: "hallo", startMs: 0, endMs: 1000 },
      { text: "welt", startMs: 1000, endMs: 2000 },
    ];
    const engine: TranscriptionEngine = new FakeTranscriptionEngine(canned);
    const fake = engine as FakeTranscriptionEngine;

    expect(fake.loaded).toBe(false);
    await engine.load(() => {});
    expect(fake.loaded).toBe(true);

    expect(fake.warmedUp).toBe(false);
    await engine.warmup();
    expect(fake.warmedUp).toBe(true);

    // One `transcribe()` serves live windows and imported files alike (KTD-W3).
    const segments = await engine.transcribe(new Float32Array(16000), LANG);
    expect(segments).toEqual(canned);

    expect(fake.disposed).toBe(false);
    engine.dispose();
    expect(fake.disposed).toBe(true);
  });

  it("rejects out-of-order lifecycle calls instead of silently proceeding in a broken state", async () => {
    const notWarmedUp: TranscriptionEngine = new FakeTranscriptionEngine();
    await notWarmedUp.load(() => {});
    await expect(notWarmedUp.transcribe(new Float32Array(160), LANG)).rejects.toThrow();

    const notLoaded: TranscriptionEngine = new FakeTranscriptionEngine();
    await expect(notLoaded.warmup()).rejects.toThrow();
  });

  it("reports progress via load()'s callback for each tick the engine makes", async () => {
    const engine: TranscriptionEngine = new FakeTranscriptionEngine();
    const ticks: number[] = [];

    await engine.load((fraction) => ticks.push(fraction));

    expect(ticks).toEqual([0, 0.5, 1]);
  });

  it("returns the fake's canned segments unchanged from transcribe()", async () => {
    const canned: TranscriptSegment[] = [{ text: "einzelnes segment", startMs: 500, endMs: 900 }];
    const engine: TranscriptionEngine = new FakeTranscriptionEngine(canned);

    await engine.load(() => {});
    await engine.warmup();

    await expect(engine.transcribe(new Float32Array(8000), LANG)).resolves.toEqual(canned);
    await expect(engine.transcribe(new Float32Array(0), LANG)).resolves.toEqual([]);
  });
});
