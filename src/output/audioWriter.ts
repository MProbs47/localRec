/**
 * Pure byte passthrough from `recorder.ts`'s `startOpusRecorder({ onChunk })`
 * blobs to an `AppendableFile`. No re-encoding, no re-muxing: the recorder
 * already produces Opus-in-WebM (or the platform's MP4 fallback) chunks that
 * are valid to just concatenate onto the growing output file.
 */
import type { AppendableFile } from './fileSink';

/**
 * Thin I/O wrapper over one `.webm` `AppendableFile`: opens once at session
 * start (by the caller), then `writeChunk()` once per recorder chunk, in
 * arrival order.
 */
export class AudioWriter {
  readonly #file: AppendableFile;

  constructor(file: AppendableFile) {
    this.#file = file;
  }

  /** Appends one recorder chunk (a `MediaRecorder`/`recorder.ts` `onChunk` blob) verbatim. */
  async writeChunk(chunk: Blob): Promise<void> {
    const buffer = await chunk.arrayBuffer();
    await this.#file.append(new Uint8Array(buffer));
  }

  /** Releases the underlying file. Safe to call once the session is done. */
  async close(): Promise<void> {
    await this.#file.close();
  }
}
