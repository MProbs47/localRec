/**
 * The coded failure taxonomy for reading a recording's audio, plus the one
 * constant every stage agrees on, `TARGET_SAMPLE_RATE`. The ranged reader
 * (`audio/pcmRangeSource.ts`, `audio/fileRangeReader.ts`) produces these same
 * coded failures, so the error screen and its support text are consistent
 * regardless of which stage failed.
 */

/** 16 kHz mono is the fixed target for every model in this codebase (KTD10) — diarization and batch transcription both consume exactly this shape. */
export const TARGET_SAMPLE_RATE = 16000;

/** Which step failed. One code per *distinct cause*, so a report can say whether the codec was missing, the container broken, or the file too long, instead of one generic "unsupported or corrupt data" message. */
export type AudioDecodeErrorCode =
  /** Zero bytes, or an audio track whose duration is at or below zero. */
  | "AUDIO_EMPTY_FILE"
  /** The container could not be opened, or the platform has no decoder for its codec (the AC-3 / xHE-AAC case). */
  | "AUDIO_DECODE_REJECTED"
  /** The file opened, but carries no audio track the demuxer surfaces — a video-only file, say. */
  | "AUDIO_NO_AUDIO_TRACK"
  /** A range failed part-way through a run. Names the range, so a long run that dies says where. */
  | "AUDIO_RANGE_READ_FAILED";

/**
 * One short English line per code, shown under the localised headline on the
 * error screen. **Deliberately not translated** (owner's call): these are
 * support text, and a report that reads the same in every locale is one that
 * can be compared across users and pasted into an issue as-is. The localised
 * part of that screen stays the headline above it.
 */
export const AUDIO_DECODE_CODE_DESCRIPTIONS: Record<AudioDecodeErrorCode, string> = {
  AUDIO_EMPTY_FILE: "The selected file contains no audio.",
  AUDIO_DECODE_REJECTED:
    "This file could not be opened, or its audio codec is one this browser cannot decode.",
  AUDIO_NO_AUDIO_TRACK: "This file contains no audio track the reader can use.",
  AUDIO_RANGE_READ_FAILED: "Reading a section of the recording failed part-way through.",
};

/**
 * Thrown for any failure reading a recording's audio — an empty file, a
 * malformed container, a codec the platform lacks, or a range that could not be
 * read. Callers get one clean, typed failure to catch and surface as a UX
 * error, never a raw demuxer exception.
 */
export class AudioDecodeError extends Error {
  /** Which step failed — the discriminating fact, kept as data rather than only as prose in `message`. */
  readonly code: AudioDecodeErrorCode;
  /** The message as passed to the constructor, without the `code: ` prefix that `message` carries. */
  readonly reason: string;
  /**
   * The copy-paste support report (`audioDiagnostics.ts`), attached only when a
   * `diagnose` collector was supplied — absent in tests and in any caller that
   * doesn't want the extra file read.
   */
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

/**
 * Builds the copy-paste report for a failure. Takes the original `Blob` and
 * must never throw; a rejection here is swallowed so diagnostics can't mask the
 * real failure. Production: `collectAudioDecodeDiagnostics` from
 * `audioDiagnostics.ts`.
 */
export type AudioDecodeDiagnose = (
  blob: Blob,
  failure: {
    code: AudioDecodeErrorCode;
    cause: unknown;
    /** The container the reader already sniffed from a bounded head slice — passed on so the collector need not read the whole file. */
    container?: import("./audioDiagnostics").ContainerInfo;
    /** One line describing how decoding happens. Supplied by the reader, which owns that fact. */
    audioContext?: string;
  },
) => Promise<string>;
