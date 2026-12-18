/** The fixed 16 kHz mono input of every model (KTD10). */
export const TARGET_SAMPLE_RATE = 16000;

export type AudioDecodeErrorCode =
  | "AUDIO_EMPTY_FILE"
  | "AUDIO_DECODE_REJECTED"
  | "AUDIO_NO_AUDIO_TRACK"
  | "AUDIO_RANGE_READ_FAILED";

export class AudioDecodeError extends Error {
  readonly code: AudioDecodeErrorCode;
  readonly reason: string;
  /** Present only when a `diagnose` collector was supplied. */
  readonly details?: string;

  constructor(
    code: AudioDecodeErrorCode,
    message: string,
    options?: { cause?: unknown; details?: string },
  ) {
    super(`${code}: ${message}`, { cause: options?.cause });
    this.name = "AudioDecodeError";
    this.code = code;
    this.reason = message;
    this.details = options?.details;
  }
}

/** Must never throw; a rejection is swallowed so diagnostics cannot mask the real failure (ADR-0005). */
export type AudioDecodeDiagnose = (
  blob: Blob,
  failure: {
    code: AudioDecodeErrorCode;
    cause: unknown;
    /** Sniffed by the reader from a bounded head, so the collector need not re-read the whole file. */
    container?: import("./audioDiagnostics").ContainerInfo;
    audioContext?: string;
  },
) => Promise<string>;
