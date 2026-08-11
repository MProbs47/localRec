/**
 * The coded failure taxonomy for reading a recording's audio — plus the one
 * constant every stage of that reading agrees on, `TARGET_SAMPLE_RATE`. (The
 * header said "and nothing else" while the constant sat right below it; the
 * constant is the honest exception, not an oversight — it predates the split
 * and every consumer already imports it from here.)
 *
 * **What used to be here, and why it is gone.** This module owned
 * `decodeAudioBlobTo16kMonoPcm`: one `decodeAudioData` call over a whole file,
 * plus the `AudioContext` routing, downmix and resample chain around it. Its own
 * header called blockwise decoding "explicitly NOT built here (YAGNI)" and
 * sketched the seam a later chunked variant would need. Plan 011 built exactly
 * that seam — `audio/pcmRangeSource.ts` and `audio/fileRangeReader.ts` — and
 * the whole-file path is retired rather than left standing beside it, because a
 * 4 h recording decoded whole is several GB and Chromium reports that
 * allocation failure as an undecodable file. There is no `AudioContext` in the
 * audio pipeline any more.
 *
 * **What survived, deliberately.** The error taxonomy did, because it is the
 * one good thing that came out of a real support case: a customer's Edge
 * refused a file their own player played, with one generic message that fit
 * four unrelated causes. A code the user can read out loud, plus the
 * copy-paste report `audioDiagnostics.ts` builds, is the cheapest possible fix
 * for that — and the ranged reader produces the same coded failures, so the
 * error screen and its support text are unchanged.
 *
 * **The codes were pruned to the ones still reachable**, explicitly rather than
 * by leaving dead ones standing:
 *  - `AUDIO_CONTEXT_UNAVAILABLE` / `AUDIO_CONTEXT_FAILED` — no Web Audio
 *    context is opened anywhere in this pipeline now, so neither can occur.
 *  - `AUDIO_DECODE_EMPTY` — a decoder returning nothing for a stretch is a
 *    normal empty range now, not a failure; a file with no audio at all is
 *    `AUDIO_EMPTY_FILE`.
 *  - `AUDIO_READ_FAILED` — superseded: a read that fails while opening the file
 *    is `AUDIO_DECODE_REJECTED` (with the underlying message), and one that
 *    fails mid-recording is `AUDIO_RANGE_READ_FAILED`, which additionally says
 *    WHICH range died. That distinction is worth more than the old code was:
 *    it separates "this file is unusable" from "hour three of this run failed".
 */

/** 16 kHz mono is the fixed target for every model in this codebase (KTD10) — diarization and batch transcription both consume exactly this shape. */
export const TARGET_SAMPLE_RATE = 16000;

/**
 * Which step failed. One code per *distinct cause*, because these used to
 * collapse into one "unsupported or corrupt data" message and that message cost
 * a real support case its diagnosis: a customer's Edge produced it for a file
 * their own audio player played, and nothing in the app could say whether the
 * codec was missing, the container broken, or the file simply too long.
 */
export type AudioDecodeErrorCode =
  /** Zero bytes, or an audio track whose duration is at or below zero. */
  | 'AUDIO_EMPTY_FILE'
  /** The container could not be opened, or the platform has no decoder for its codec (the AC-3 / xHE-AAC case). */
  | 'AUDIO_DECODE_REJECTED'
  /** The file opened, but carries no audio track the demuxer surfaces — a video-only file, say. */
  | 'AUDIO_NO_AUDIO_TRACK'
  /** A range failed part-way through a run. Names the range, so a long run that dies says where. */
  | 'AUDIO_RANGE_READ_FAILED';

/**
 * One short English line per code, shown under the localised headline on the
 * error screen. **Deliberately not translated** (owner's call): these are
 * support text, and a report that reads the same in every locale is one that
 * can be compared across users and pasted into an issue as-is. The localised
 * part of that screen stays the headline above it.
 */
export const AUDIO_DECODE_CODE_DESCRIPTIONS: Record<AudioDecodeErrorCode, string> = {
  AUDIO_EMPTY_FILE: 'The selected file contains no audio.',
  AUDIO_DECODE_REJECTED: 'This file could not be opened, or its audio codec is one this browser cannot decode.',
  AUDIO_NO_AUDIO_TRACK: 'This file contains no audio track the reader can use.',
  AUDIO_RANGE_READ_FAILED: 'Reading a section of the recording failed part-way through.',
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
  /**
   * The copy-paste support report (`audioDiagnostics.ts`), attached only when a
   * `diagnose` collector was supplied — absent in tests and in any caller that
   * doesn't want the extra file read.
   */
  readonly details?: string;

  constructor(code: AudioDecodeErrorCode, message: string, options?: { cause?: unknown; details?: string }) {
    super(`${code}: ${message}`, { cause: options?.cause });
    this.name = 'AudioDecodeError';
    this.code = code;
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
    container?: import('./audioDiagnostics').ContainerInfo;
    /** The rate the pipeline targets, so the report's cost estimate matches what actually happened. */
    decodeSampleRate?: number;
    /** One line describing how decoding happens. Supplied by the reader, which owns that fact. */
    audioContext?: string;
  },
) => Promise<string>;
