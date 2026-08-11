/**
 * The one component in the pipeline that knows about containers and codecs
 * (plan 011, U1 — R4). Everything to its right sees only 16 kHz mono ranges.
 *
 * **What actually reads the file.** Mediabunny (MPL-2.0, pinned) demuxes the
 * container in TypeScript and hands the packets to the browser's own WebCodecs
 * `AudioDecoder`. It has zero runtime dependencies and ships no `.wasm`, which
 * is what keeps the product promise intact: the reader is ordinary JavaScript
 * in the app bundle, precached with the rest of the shell, so an import works
 * offline even on a first load — there is no binary to fetch and no asset path
 * a library could resolve against a CDN (R11, R12).
 *
 * **The codec set is the browser's, and that is the accepted trade** (KTD12).
 * WebCodecs decodes what the platform decodes — AAC-LC and Opus everywhere
 * this app's WebGPU requirement already holds. AC-3, DTS and xHE-AAC stay
 * undecodable, exactly as before; the difference is that this file ASKS
 * (`canDecode()`) and produces the existing named-codec diagnostic report
 * instead of a generic failure (R6).
 *
 * **Fail closed at the seam, before any range is requested.** Five gates, each
 * producing the coded `AudioDecodeError` the error screen already renders,
 * because every one of them is reachable with user-supplied bytes: the whole
 * open sequence is wrapped (the demuxers are assertion-heavy and a malformed
 * container escapes as an untyped error otherwise), no primary audio track, a
 * duration at or below zero, a declared duration beyond `MAX_DURATION_SEC`
 * (nothing else bounds the range loop below), and a codec the platform cannot
 * decode.
 *
 * **The failure report never reads the whole file.** `collectAudioDecodeDiagnostics`
 * re-reads the entire blob when no container is supplied — which is exactly the
 * allocation the failure it is explaining could not afford. A `ContainerInfo`
 * sniffed from a bounded head slice is passed in instead, with the codec the
 * reader itself reported appended as a note, because on a file whose `moov`
 * sits at the end the head slice alone cannot name it.
 *
 * **Everything decidable is injected** (`openInput`, `createSampleReader`),
 * same discipline the retired whole-file decoder applied to its own seam:
 * there is no WebCodecs under Vitest, so the gates, the mapping to coded
 * failures, the
 * head-slice sniff and the scan progress are all exercised for real by fakes.
 * Only `openMediabunnyInput` at the bottom — the `new Input(...)` call itself —
 * is the documented reality boundary.
 */
import { AudioSampleSink, ALL_FORMATS, BlobSource, Input } from 'mediabunny';
import {
  AudioDecodeError,
  TARGET_SAMPLE_RATE,
  type AudioDecodeDiagnose,
  type AudioDecodeErrorCode,
} from '../diarization/audioDecode';
import { describeThrown, sniffContainer, type ContainerInfo } from '../diarization/audioDiagnostics';
import {
  DEFAULT_RANGE_LENGTH_SEC,
  PcmRangeReadError,
  rangeCountFor,
  readPcmRanges,
  roundToSegmentationWindow,
  type DecodedSampleLike,
  type PcmRange,
  type PcmRangeSource,
  type RangeSampleReader,
} from './pcmRangeSource';

/**
 * How much of the file the failure report is allowed to read. Enough for an
 * `ftyp` brand plus a front-loaded `moov`; bounded so the report can still be
 * built on a file whose whole-blob allocation is what failed in the first
 * place.
 */
export const DIAGNOSTIC_HEAD_BYTES = 1024 * 1024;

/**
 * The declared duration has no upper bound otherwise, and `rangeCount` and
 * the range loop are both driven directly by it — a container that declares
 * an absurd duration (malformed, or crafted, since these bytes are
 * user-supplied) makes `ranges()` iterate essentially forever, yielding
 * nothing, with no `AbortSignal` in that loop to stop it. That is worse than
 * any of the four failures above: those throw a coded error immediately,
 * this one would just never finish.
 *
 * 24 h is chosen with room to spare over the 4 h recording this plan is
 * built for — six times over — while still bounding the crafted case tightly
 * enough to matter: at the default 600 s range length, 24 h is 144 ranges,
 * not the millions a multi-year duration would ask for.
 */
export const MAX_DURATION_SEC = 24 * 60 * 60;

/** The slice of a reader audio track this module uses. Mediabunny's `InputAudioTrack` satisfies it structurally. */
export interface AudioTrackLike {
  readonly codec: string | null;
  /** The PRECISE duration in seconds — range arithmetic depends on it, so never the approximate variant. */
  computeDuration(): Promise<number>;
  /** `false` (not a throw) when the platform lacks the decoder — the clean hook for R6. */
  canDecode(): Promise<boolean>;
  getCodecParameterString(): Promise<string | null>;
}

/** The slice of an opened input this module uses. */
export interface MediaInputLike {
  /** `null` when the file carries no audio track the demuxer surfaces. */
  getPrimaryAudioTrack(): Promise<AudioTrackLike | null>;
  /** Releases the stream readers. Undisposed inputs accumulate across an import, a re-run and repeated sessions in one page lifetime. */
  dispose(): Promise<void>;
  /** Total bytes, for turning read offsets into a scan fraction. Absent/null when unknown. */
  getSizeOrNull?(): Promise<number | null>;
  /** Subscribes to the source's byte reads; returns an unsubscribe. */
  onRead?(listener: (range: { start: number; end: number }) => void): () => void;
}

export type OpenMediaInput = (file: Blob) => MediaInputLike;
export type CreateSampleReader = (track: AudioTrackLike) => RangeSampleReader;

export interface OpenFileRangeSourceOptions {
  /** Rounded up to the segmentation window; defaults to `DEFAULT_RANGE_LENGTH_SEC`. */
  rangeLengthSec?: number;
  /** 0..1 across the ranges, reaching 1 with the last one. */
  onProgress?: (fraction: number) => void;
  /**
   * 0..1 while the duration is being established. On the app's own `.webm`
   * this is a full-file cluster walk (MediaRecorder writes no Cues), so it can
   * take a while on a 4 h recording — long enough that sitting at zero reads
   * as a hang.
   */
  onScanProgress?: (fraction: number) => void;
  /** Builds the copy-paste report for a failure; production passes `collectAudioDecodeDiagnostics`. */
  diagnose?: AudioDecodeDiagnose;
  openInput?: OpenMediaInput;
  createSampleReader?: CreateSampleReader;
}

/**
 * Turns the source's byte reads into a monotonic 0..1 scan fraction. Monotonic
 * on purpose: a demuxer seeks backwards as well as forwards, and a progress
 * bar that goes backwards reads as a fault.
 */
export function createScanProgressListener(
  sizeBytes: number,
  report: (fraction: number) => void,
): (range: { start: number; end: number }) => void {
  let furthest = 0;
  return ({ end }) => {
    if (!(sizeBytes > 0)) return;
    const fraction = Math.max(0, Math.min(1, end / sizeBytes));
    if (fraction <= furthest) return;
    furthest = fraction;
    report(fraction);
  };
}

/**
 * Sniffs the container from a bounded head slice and appends whatever the
 * reader itself could say about the codec. Never throws — it runs inside an
 * error path, where a diagnostics bug that masked the real failure would be
 * strictly worse than no diagnostics.
 */
export async function sniffContainerHead(
  file: Blob,
  codecNote?: string,
  headBytes = DIAGNOSTIC_HEAD_BYTES,
): Promise<ContainerInfo> {
  let info: ContainerInfo;
  try {
    const head = await file.slice(0, headBytes).arrayBuffer();
    info = sniffContainer(new Uint8Array(head));
    if (file.size > headBytes) {
      info.notes.push(`sniffed from the first ${headBytes} bytes only — the whole file was never read`);
    }
  } catch (error) {
    info = { container: 'unreadable', notes: [`reading the file head failed: ${describeThrown(error)}`] };
  }
  // On a file whose `moov` sits at the end, the head slice alone cannot name
  // the codec — but the reader already parsed it, so ask it instead.
  if (codecNote) info.notes.push(codecNote);
  return info;
}

/**
 * Opens `file` as consecutive 16 kHz mono ranges. Throws `AudioDecodeError`
 * — never a raw demuxer exception — for an empty file, a file with no usable
 * audio track, a malformed container, a declared duration beyond
 * `MAX_DURATION_SEC`, or a codec the platform cannot decode, and attaches the
 * existing diagnostic report when a `diagnose` collector is supplied.
 *
 * The caller owns `dispose()` and must call it in a `finally`.
 */
export async function openFileRangeSource(
  file: Blob,
  options: OpenFileRangeSourceOptions = {},
): Promise<PcmRangeSource> {
  const openInput = options.openInput ?? openMediabunnyInput;
  const createSampleReader = options.createSampleReader ?? createMediabunnySampleReader;

  /** Whatever the reader managed to say about the codec before failing — the fact R6's report exists to carry. */
  let codecNote: string | undefined;
  let input: MediaInputLike | undefined;

  const fail = async (code: AudioDecodeErrorCode, message: string, cause?: unknown): Promise<never> => {
    let details: string | undefined;
    if (options.diagnose) {
      try {
        details = await options.diagnose(file, {
          code,
          cause,
          container: await sniffContainerHead(file, codecNote),
          decodeSampleRate: TARGET_SAMPLE_RATE,
          audioContext: 'not used — the container is demuxed in TypeScript and decoded by WebCodecs',
        });
      } catch {
        // Diagnostics are a nice-to-have; the failure below is not.
      }
    }
    await disposeQuietly(input);
    throw new AudioDecodeError(code, message, { cause, details });
  };

  if (file.size === 0) {
    return fail('AUDIO_EMPTY_FILE', 'file is empty (0 bytes) — nothing to decode');
  }

  let track: AudioTrackLike | null;
  let durationSec: number;
  try {
    input = openInput(file);
    await attachScanProgress(input, options.onScanProgress);
    track = await input.getPrimaryAudioTrack();
    if (track) codecNote = await describeCodec(track);
    if (!track) {
      return fail('AUDIO_NO_AUDIO_TRACK', 'the file carries no primary audio track');
    }
    durationSec = await track.computeDuration();
  } catch (cause) {
    // The demuxers are assertion-heavy: a malformed container escapes as an
    // untyped error unless the whole open sequence is wrapped.
    if (cause instanceof AudioDecodeError) throw cause;
    return fail('AUDIO_DECODE_REJECTED', describeThrown(cause), cause);
  }

  if (!(durationSec > 0)) {
    return fail('AUDIO_EMPTY_FILE', `the audio track reports a duration of ${durationSec} s`);
  }

  if (durationSec > MAX_DURATION_SEC) {
    // Coded as `AUDIO_DECODE_REJECTED` rather than a new code (the taxonomy in
    // `audioDecode.ts` is pruned deliberately, and this file does not own it):
    // that code already covers "the container could not be opened" for a
    // malformed container and for a codec this reader declines to act on
    // (`canDecode()` false, just below). A declared duration this reader
    // refuses to trust — and therefore refuses to loop over — is the same
    // kind of refusal, not "no audio" (`AUDIO_EMPTY_FILE`, which is about a
    // duration at or below zero) and not a range dying mid-run
    // (`AUDIO_RANGE_READ_FAILED`, which never starts here).
    return fail(
      'AUDIO_DECODE_REJECTED',
      `the audio track reports a duration of ${durationSec} s, beyond the ${MAX_DURATION_SEC} s (24 h) this reader will act on`,
    );
  }

  // `canDecode()` returns false rather than throwing — this is the AC-3 /
  // xHE-AAC case, and the one the named-codec report exists for.
  let decodable: boolean;
  try {
    decodable = await track.canDecode();
  } catch (cause) {
    return fail('AUDIO_DECODE_REJECTED', describeThrown(cause), cause);
  }
  if (!decodable) {
    return fail('AUDIO_DECODE_REJECTED', `this browser cannot decode ${codecNote ?? 'the file’s audio codec'}`);
  }

  const rangeLengthSec = roundToSegmentationWindow(options.rangeLengthSec ?? DEFAULT_RANGE_LENGTH_SEC);
  const durationMs = durationSec * 1000;
  const read = createSampleReader(track);
  const openedInput = input;

  return {
    durationMs,
    rangeCount: rangeCountFor(durationMs, rangeLengthSec),
    async *ranges(): AsyncGenerator<PcmRange, void, undefined> {
      // A failing range no longer ends the run (R19, owner decision): it comes
      // through carrying its own `error`, and the consumer marks the gap. What
      // this layer still owes is the DIAGNOSTIC — the pasteable report R6
      // exists for. It is built for the first failure only: the report is an
      // expensive re-read of the file head plus a container sniff, and a
      // recording whose decoder has given up produces one per remaining range,
      // all saying the same thing.
      let reported = false;
      for await (const range of readPcmRanges({ durationMs, read, rangeLengthSec, onProgress: options.onProgress })) {
        if (range.error && !reported) {
          reported = true;
          const details = await buildRangeFailureDetails(file, options.diagnose, codecNote, range.error);
          // eslint-disable-next-line no-console
          console.error('[import] range read failed:', range.error.message, range.error.cause, '\n', details);
        }
        yield range;
      }
    },
    async dispose() {
      await disposeQuietly(openedInput);
    },
  };
}

async function buildRangeFailureDetails(
  file: Blob,
  diagnose: AudioDecodeDiagnose | undefined,
  codecNote: string | undefined,
  cause: PcmRangeReadError,
): Promise<string | undefined> {
  if (!diagnose) return undefined;
  try {
    const container = await sniffContainerHead(file, codecNote);
    container.notes.push(`failed while reading range ${cause.rangeIndex} (${cause.startSec.toFixed(1)}–${cause.endSec.toFixed(1)} s)`);
    return await diagnose(file, {
      code: 'AUDIO_RANGE_READ_FAILED',
      cause: cause.cause,
      container,
      decodeSampleRate: TARGET_SAMPLE_RATE,
      audioContext: 'not used — the container is demuxed in TypeScript and decoded by WebCodecs',
    });
  } catch {
    return undefined;
  }
}

/** Best-effort one-liner naming the codec, for the report. Never throws — a report is worthless if building it can fail. */
async function describeCodec(track: AudioTrackLike): Promise<string | undefined> {
  try {
    const parameters = await track.getCodecParameterString();
    const codec = track.codec ?? 'unknown';
    return parameters ? `reader reports codec ${codec} (${parameters})` : `reader reports codec ${codec}`;
  } catch {
    return track.codec ? `reader reports codec ${track.codec}` : undefined;
  }
}

async function attachScanProgress(input: MediaInputLike, report?: (fraction: number) => void): Promise<void> {
  if (!report || !input.onRead || !input.getSizeOrNull) return;
  try {
    const size = await input.getSizeOrNull();
    if (!size) return;
    input.onRead(createScanProgressListener(size, report));
  } catch {
    // Progress is a courtesy; failing to wire it must not fail the open.
  }
}

async function disposeQuietly(input: MediaInputLike | undefined): Promise<void> {
  try {
    await input?.dispose();
  } catch {
    // Disposing an input that never fully opened is not worth reporting.
  }
}

// --- Real reader Andockpunkt ------------------------------------------------
//
// The only part of this file a unit test cannot reach: constructing the real
// `Input` and its `AudioSampleSink`. Everything those objects DECIDE is behind
// the structural types above.

function openMediabunnyInput(file: Blob): MediaInputLike {
  const source = new BlobSource(file);
  const input = new Input({ source, formats: ALL_FORMATS });
  return {
    getPrimaryAudioTrack: () => input.getPrimaryAudioTrack(),
    dispose: async () => input.dispose(),
    getSizeOrNull: () => source.getSizeOrNull(),
    onRead: (listener) => source.on('read', (range) => listener(range)),
  };
}

function createMediabunnySampleReader(track: AudioTrackLike): RangeSampleReader {
  // `AudioSampleSink` takes the concrete track; the structural type above is
  // what the rest of this module programs against.
  const sink = new AudioSampleSink(track as unknown as ConstructorParameters<typeof AudioSampleSink>[0]);
  return (startSec, endSec) => sink.samples(startSec, endSec) as AsyncIterable<DecodedSampleLike>;
}
