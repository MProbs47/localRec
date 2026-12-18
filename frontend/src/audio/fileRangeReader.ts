/**
 * The one component that knows containers and codecs (R4); everything to its right sees only 16 kHz mono
 * Ranges. Fails closed before any Range is requested, with a coded `AudioDecodeError`. Decisions: ADR-0004.
 * `openInput`/`createSampleReader` are injected (no WebCodecs under Vitest); only the access point at the
 * bottom is the reality boundary.
 */
import { ALL_FORMATS, AudioSampleSink, BlobSource, Input } from "mediabunny";
import {
  type AudioDecodeDiagnose,
  AudioDecodeError,
  type AudioDecodeErrorCode,
} from "./audioDecode";
import {
  type ContainerInfo,
  collectAudioDecodeDiagnostics,
  describeThrown,
  sniffContainer,
} from "./audioDiagnostics";
import {
  DEFAULT_RANGE_LENGTH_SEC,
  type DecodedSampleLike,
  type PcmRange,
  type PcmRangeReadError,
  type PcmRangeSource,
  type RangeSampleReader,
  rangeCountFor,
  readPcmRanges,
  roundToSegmentationWindow,
} from "./pcmRangeSource";

/** How much of the file the failure report may read; bounded so it can be built where a whole-blob allocation failed (ADR-0004). */
export const DIAGNOSTIC_HEAD_BYTES = 1024 * 1024;

/** Upper bound on the declared duration: it drives the Range loop, so a crafted one would iterate almost forever (ADR-0004). */
export const MAX_DURATION_SEC = 24 * 60 * 60;

export interface AudioTrackLike {
  readonly codec: string | null;
  readonly numberOfChannels: number;
  readonly sampleRate: number;
  /** The PRECISE duration in seconds; Range arithmetic depends on it. */
  computeDuration(): Promise<number>;
  /** `false`, not a throw, when the platform lacks the decoder (R6). */
  canDecode(): Promise<boolean>;
  getCodecParameterString(): Promise<string | null>;
}

export interface MediaInputLike {
  getPrimaryAudioTrack(): Promise<AudioTrackLike | null>;
  /** Releases the stream readers; undisposed inputs accumulate across imports and re-runs. */
  dispose(): Promise<void>;
}

/** Reader facts for the failure report: the codec also names the failure, the track facts only join the notes. */
interface ReaderNotes {
  codec?: string;
  track?: string;
}

type OpenMediaInput = (file: Blob) => MediaInputLike;
type CreateSampleReader = (track: AudioTrackLike) => RangeSampleReader;

export interface OpenFileRangeSourceOptions {
  /** Rounded up to the segmentation window. */
  rangeLengthSec?: number;
  diagnose?: AudioDecodeDiagnose;
  openInput?: OpenMediaInput;
  createSampleReader?: CreateSampleReader;
}

/** Sniffs the container from a bounded head slice. Never throws: it runs in an error path (ADR-0004). */
export async function sniffContainerHead(
  file: Blob,
  codecNote?: string,
  headBytes = DIAGNOSTIC_HEAD_BYTES,
): Promise<ContainerInfo> {
  let info: ContainerInfo;
  try {
    const sliced = file.size > headBytes;
    const head = await file.slice(0, headBytes).arrayBuffer();
    info = sniffContainer(new Uint8Array(head));
    if (sliced) {
      info.notes.push(
        `sniffed from the first ${headBytes} bytes only — the whole file was never read`,
      );
    }
  } catch (error) {
    info = {
      container: "unreadable",
      notes: [`reading the file head failed: ${describeThrown(error)}`],
    };
  }
  // The head cannot name the codec (`moov` may sit at the end), but the reader parsed it.
  if (codecNote) info.notes.push(codecNote);
  return info;
}

/** Opens `file` as consecutive 16 kHz mono Ranges; throws `AudioDecodeError`, never a raw demuxer exception (ADR-0004). The caller owns `dispose()`, in a `finally`. */
export async function openFileRangeSource(
  file: Blob,
  options: OpenFileRangeSourceOptions = {},
): Promise<PcmRangeSource> {
  const openInput = options.openInput ?? openMediabunnyInput;

  const notes: ReaderNotes = {};
  let input: MediaInputLike | undefined;

  const fail = async (
    code: AudioDecodeErrorCode,
    message: string,
    cause?: unknown,
  ): Promise<never> => {
    const details = await buildOpenFailureDetails({
      file,
      diagnose: options.diagnose,
      notes,
      code,
      cause,
    });
    await disposeQuietly(input);
    throw new AudioDecodeError(code, message, { cause, details });
  };

  if (file.size === 0) {
    return fail("AUDIO_EMPTY_FILE", "file is empty (0 bytes) — nothing to decode");
  }

  let track: AudioTrackLike | null;
  let durationSec: number;
  try {
    input = openInput(file);
    track = await input.getPrimaryAudioTrack();
    if (track) notes.codec = await describeCodec(track);
    durationSec = track ? await track.computeDuration() : 0;
    if (track) notes.track = describeTrack(track, durationSec);
  } catch (cause) {
    // Demuxers are assertion-heavy: wrap the whole open sequence; every failure goes through `fail` once.
    if (cause instanceof AudioDecodeError) {
      return fail(cause.code, cause.reason, cause);
    }
    return fail("AUDIO_DECODE_REJECTED", describeThrown(cause), cause);
  }

  // Outside the `try`: `fail` throws, and inside it that throw would be caught above.
  if (!track) {
    return fail("AUDIO_NO_AUDIO_TRACK", "the file carries no primary audio track");
  }

  const durationProblem = checkDuration(durationSec);
  if (durationProblem) return fail(durationProblem.code, durationProblem.message);

  const undecodable = await checkDecodable(track, notes.codec);
  if (undecodable) return fail("AUDIO_DECODE_REJECTED", undecodable.message, undecodable.cause);

  return buildRangeSource({ file, options, track, durationSec, notes, input });
}

/** The production reader for both post-hoc entry points, so they share failure behaviour (KTD16, ADR-0004). Safe at module scope: nothing touches a browser API until it is called. */
export function openProductionRangeSource(blob: Blob): Promise<PcmRangeSource> {
  return openFileRangeSource(blob, { diagnose: collectAudioDecodeDiagnostics });
}

// `canDecode()` returns false rather than throwing (AC-3 / xHE-AAC); the report then names the codec (R6).
async function checkDecodable(
  track: AudioTrackLike,
  codecNote: string | undefined,
): Promise<{ message: string; cause?: unknown } | undefined> {
  try {
    if (await track.canDecode()) return undefined;
  } catch (cause) {
    return { message: describeThrown(cause), cause };
  }
  return { message: `this browser cannot decode ${codecNote ?? "the file’s audio codec"}` };
}

interface RangeSourceInput {
  file: Blob;
  options: OpenFileRangeSourceOptions;
  track: AudioTrackLike;
  durationSec: number;
  notes: ReaderNotes;
  input: MediaInputLike | undefined;
}

function buildRangeSource({
  file,
  options,
  track,
  durationSec,
  notes,
  input,
}: RangeSourceInput): PcmRangeSource {
  const createSampleReader = options.createSampleReader ?? createMediabunnySampleReader;
  const rangeLengthSec = roundToSegmentationWindow(
    options.rangeLengthSec ?? DEFAULT_RANGE_LENGTH_SEC,
  );
  const durationMs = durationSec * 1000;
  const read = createSampleReader(track);

  return {
    durationMs,
    rangeCount: rangeCountFor(durationMs, rangeLengthSec),
    ranges: () =>
      diagnosedRanges({
        file,
        diagnose: options.diagnose,
        notes,
        durationMs,
        read,
        rangeLengthSec,
      }),
    async dispose() {
      await disposeQuietly(input);
    },
  };
}

interface DiagnosedRangesInput {
  file: Blob;
  diagnose: AudioDecodeDiagnose | undefined;
  notes: ReaderNotes;
  durationMs: number;
  read: RangeSampleReader;
  rangeLengthSec: number;
}

async function* diagnosedRanges(
  input: DiagnosedRangesInput,
): AsyncGenerator<PcmRange, void, undefined> {
  // R19: a failing Range comes through carrying its own `error`. The report is built for the first
  // failure only: it re-reads the head, and a dead decoder fails every remaining Range alike (ADR-0004).
  let reported = false;
  for await (const range of readPcmRanges({
    durationMs: input.durationMs,
    read: input.read,
    rangeLengthSec: input.rangeLengthSec,
  })) {
    if (range.error && !reported) {
      reported = true;
      range.error.details = await buildRangeFailureDetails(
        input.file,
        input.diagnose,
        input.notes,
        range.error,
      );
    }
    yield range;
  }
}

function checkDuration(
  durationSec: number,
): { code: AudioDecodeErrorCode; message: string } | undefined {
  if (!(durationSec > 0)) {
    return {
      code: "AUDIO_EMPTY_FILE",
      message: `the audio track reports a duration of ${durationSec} s`,
    };
  }
  if (durationSec > MAX_DURATION_SEC) {
    // `AUDIO_DECODE_REJECTED`, not a new code: the taxonomy in `audioDecode.ts` is not owned here (ADR-0004).
    return {
      code: "AUDIO_DECODE_REJECTED",
      message: `the audio track reports a duration of ${durationSec} s, beyond the ${MAX_DURATION_SEC} s (24 h) this reader will act on`,
    };
  }
  return undefined;
}

async function buildOpenFailureDetails({
  file,
  diagnose,
  notes,
  code,
  cause,
}: {
  file: Blob;
  diagnose: AudioDecodeDiagnose | undefined;
  notes: ReaderNotes;
  code: AudioDecodeErrorCode;
  cause: unknown;
}): Promise<string | undefined> {
  if (!diagnose) return undefined;
  try {
    return await diagnose(file, {
      code,
      cause,
      container: await sniffWithReaderNotes(file, notes),
      audioContext: "not used — the container is demuxed in TypeScript and decoded by WebCodecs",
    });
  } catch {
    // Diagnostics are a nice-to-have; the failure is not.
    return undefined;
  }
}

async function buildRangeFailureDetails(
  file: Blob,
  diagnose: AudioDecodeDiagnose | undefined,
  notes: ReaderNotes,
  cause: PcmRangeReadError,
): Promise<string | undefined> {
  if (!diagnose) return undefined;
  try {
    const container = await sniffWithReaderNotes(file, notes);
    container.notes.push(
      `failed while reading range ${cause.rangeIndex} (${cause.startSec.toFixed(1)}–${cause.endSec.toFixed(1)} s)`,
    );
    return await diagnose(file, {
      code: "AUDIO_RANGE_READ_FAILED",
      cause: cause.cause,
      container,
      audioContext: "not used — the container is demuxed in TypeScript and decoded by WebCodecs",
    });
  } catch {
    return undefined;
  }
}

async function sniffWithReaderNotes(file: Blob, notes: ReaderNotes): Promise<ContainerInfo> {
  const container = await sniffContainerHead(file, notes.codec);
  if (notes.track) container.notes.push(notes.track);
  return container;
}

/** `h:mm:ss`, as a player shows it. */
function formatDuration(seconds: number): string {
  const total = Math.round(seconds);
  const minutes = Math.floor((total % 3600) / 60);
  return `${Math.floor(total / 3600)}:${String(minutes).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

/** What the reader knows about the track beyond its codec; the decode memory scales with duration, not file size. */
function describeTrack(track: AudioTrackLike, durationSec: number): string {
  return `reader reports duration ${formatDuration(durationSec)}, ${track.numberOfChannels} channels, ${track.sampleRate} Hz`;
}

/** One-liner naming the codec, for the report. Never throws. */
async function describeCodec(track: AudioTrackLike): Promise<string | undefined> {
  try {
    const parameters = await track.getCodecParameterString();
    const codec = track.codec ?? "unknown";
    return parameters
      ? `reader reports codec ${codec} (${parameters})`
      : `reader reports codec ${codec}`;
  } catch {
    return track.codec ? `reader reports codec ${track.codec}` : undefined;
  }
}

async function disposeQuietly(input: MediaInputLike | undefined): Promise<void> {
  try {
    await input?.dispose();
  } catch {
    // Not worth reporting.
  }
}

// --- Real reader access point: the only part a unit test cannot reach ---

function openMediabunnyInput(file: Blob): MediaInputLike {
  const source = new BlobSource(file);
  const input = new Input({ source, formats: ALL_FORMATS });
  return {
    getPrimaryAudioTrack: () => input.getPrimaryAudioTrack(),
    dispose: async () => input.dispose(),
  };
}

function createMediabunnySampleReader(track: AudioTrackLike): RangeSampleReader {
  // `AudioSampleSink` takes the concrete track; the structural type is what this module programs against.
  const sink = new AudioSampleSink(
    track as unknown as ConstructorParameters<typeof AudioSampleSink>[0],
  );
  return (startSec, endSec) => sink.samples(startSec, endSec) as AsyncIterable<DecodedSampleLike>;
}
