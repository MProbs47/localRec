/**
 * The one range loop in the pipeline, and the one pass over the audio (R2).
 * Opens a recording as a `PcmRangeSource`, walks the ranges exactly once,
 * feeds every configured consumer from that single pass, and closes
 * everything again — `importPipeline.ts` is a per-range step this module
 * calls, not a driver of its own. The top-level `finally` runs
 * `coordinator.stop()` and the reader's dispose unconditionally on every
 * exit path, so nothing is ever left open or stuck `active`.
 */
import type { PcmRange, PcmRangeSource } from "../audio/pcmRangeSource";
import type { SpeakerTimeline } from "../diarization/types";
import { t } from "../i18n";
import type { TranscriptSegment } from "../worker/model/transcriptionEngine";
import {
  createRangeTranscriber,
  type ImportPhase,
  type ImportPipelineCoordinator,
  type RangeTranscriber,
} from "./importPipeline";
import type { FinalSegment } from "./recordingCoordinator";

/**
 * The speaker half of a pass, as this module drives it — the worker's
 * accumulating trio with its options already bound by the caller. Omit it for a
 * transcript-only pass.
 */
export interface RangeDiarizationConsumer {
  /** Starts a run, discarding whatever a previous one left behind. */
  begin(): Promise<void>;
  /** Segments and embeds one range, offsetting it onto the recording's clock. */
  segmentAndEmbedRange(pcm: Float32Array, rangeStartMs: number): Promise<void>;
  /** Clusters every accumulated range at once and returns the timeline (KTD6). */
  finish(): Promise<SpeakerTimeline>;
}

export interface PostHocRunDeps {
  /**
   * Opens the recording as consecutive 16 kHz mono ranges — production:
   * `openFileRangeSource` with the diagnostics collector wired in. Rejections
   * (unsupported codec, no audio track, empty file) surface as-is.
   */
  openSource: (
    blob: Blob,
    hooks: { onScanProgress: (fraction: number) => void },
  ) => Promise<PcmRangeSource>;
  /**
   * The transcription half of a pass, present or absent as a whole.
   *
   * The two were separate optional fields, and every use of them had to re-ask
   * "are both here?" — a transcriber without a coordinator has nowhere to write
   * and a coordinator without a transcriber opens a session for nothing, but
   * the types allowed both. Pairing them makes the invalid combination
   * unspeakable instead of merely unbuilt. Omitted for a speakers-only second
   * pass, which writes no transcript and must not reopen the session.
   */
  transcription?: {
    /** The recording lifecycle, opened and closed once around the whole run. */
    coordinator: ImportPipelineCoordinator;
    /** Transcribes each range. */
    transcribeFile: (
      pcm: Float32Array,
      opts?: { onProgress?: (fraction: number) => void; signal?: AbortSignal },
    ) => Promise<TranscriptSegment[]>;
  };
  /**
   * Every segment as it is committed — including the gap markers a failed range
   * leaves behind, which is why this is not part of `transcription`: a pass
   * with no transcriber still produces them.
   */
  onSegment?: (segment: FinalSegment) => void;
  /** Accumulates each range's speaker embeddings; omit for a transcript-only pass. */
  diarization?: RangeDiarizationConsumer;
  /** Reports which step is running. `'decoding'` then `'transcribing'`, once each, in that order. */
  onPhase?: (phase: ImportPhase) => void;
  /**
   * 0..1, monotonic, reaching 1 exactly once at the end of each phase. During
   * `'decoding'` it tracks the duration scan; during `'transcribing'` it tracks
   * completed ranges plus the current range's own fraction. Deliberately one
   * sweep PER PHASE rather than one across the run: the two phases have
   * unrelated units and a shared bar would have to lie about one of them.
   */
  onProgress?: (fraction: number) => void;
  /** Honoured before each range starts (see `importPipeline.ts`'s Abort note). */
  signal?: AbortSignal;
  /**
   * How many ranges the recording turned out to be, reported once the file is
   * open and before the first range. This is the N in "range 3 of 24" — the
   * denominator a long run's status line needs from the start, rather than only
   * once the run is over.
   */
  onRangeCount?: (rangeCount: number) => void;
}

export interface PostHocRunResult {
  /** How many ranges the recording was read as — the denominator a long run's status line shows. */
  rangeCount: number;
  /** The speaker timeline, when a diarization consumer took part and succeeded; `null` otherwise. */
  timeline: SpeakerTimeline | null;
  /**
   * Why there is no timeline, when a diarization consumer took part and failed.
   * `undefined` both when diarization succeeded and when none was configured —
   * so `timeline === null && diarizationError` is the one shape that means "the
   * transcript is fine, the speakers are not".
   */
  diarizationError?: unknown;
  /**
   * How many ranges decoded to nothing. Not an error — a recording can hold
   * silence, and a gap at the tail is ordinary — but it IS the difference
   * between "this recording is short" and "minutes of it went missing", and
   * nothing else in the run records it. The caller decides whether a number
   * this large deserves saying out loud.
   *
   * Counts only the ranges the loop actually walked: once the last consumer
   * drops out mid-run, the loop stops pulling ranges (see the `break` in the
   * loop body below), so on that path this is a count up to the break, not
   * across the whole file.
   */
  emptyRanges: number;
  /**
   * How many ranges could not be READ. Distinct from `emptyRanges`: a range
   * that held no decodable audio is ordinary, a range that failed is a hole in
   * the recording. Each one also leaves a marker in the transcript itself, so
   * the gap survives into the exported `.txt`/`.srt` rather than living only in
   * a status line the user can dismiss.
   *
   * Same caveat as `emptyRanges`: stops counting at the same early break.
   */
  failedRanges: number;
  /** The reader's diagnostic report for the FIRST failed range, when it built one. Carried into the `RANGE_FAILED` problem's detail. */
  firstFailureDetails?: string;
}

interface PhaseProgress {
  report: (fraction: number) => void;
  begin: (phase: ImportPhase) => void;
}

// One progress channel, two phases with unrelated units — so each phase gets
// its own sweep, and within a sweep only genuine forward movement is
// reported. Without the filter the end of a range would report 1 twice (once
// from the engine finishing, once from the loop closing the range) and a
// backwards-seeking demuxer would rewind the bar, both of which read as a
// fault rather than as progress.
///
function createPhaseProgress(deps: PostHocRunDeps): PhaseProgress {
  let lastReported = -1;
  const report = (fraction: number): void => {
    const clamped = Math.max(0, Math.min(1, fraction));
    if (clamped <= lastReported) return;
    lastReported = clamped;
    deps.onProgress?.(clamped);
  };
  const begin = (phase: ImportPhase): void => {
    lastReported = -1;
    deps.onPhase?.(phase);
    report(0);
  };
  return { report, begin };
}

interface SpeakerPass {
  consumer: RangeDiarizationConsumer | undefined;
  error: unknown;
}

// SD-3: the speaker half is an ENRICHMENT of a transcript, so its failure must cost the speakers
// and nothing else — the transcription half stays fatal, because without it there is no output
// at all. Once it has failed the consumer is switched OFF for the rest of the run, not retried
// per range: a worker whose ORT session died answers every later range the same way.
async function guardSpeakers(
  pass: SpeakerPass,
  step: (consumer: RangeDiarizationConsumer) => Promise<void>,
): Promise<void> {
  if (!pass.consumer) return;
  try {
    await step(pass.consumer);
  } catch (error) {
    pass.error = error;
    pass.consumer = undefined;
  }
}

/** Cluster once, after the last range (KTD6). */
async function finishSpeakers(pass: SpeakerPass): Promise<SpeakerTimeline | null> {
  let timeline: SpeakerTimeline | null = null;
  await guardSpeakers(pass, async (consumer) => {
    timeline = await consumer.finish();
  });
  return timeline;
}

interface RangeTally {
  emptyRanges: number;
  failedRanges: number;
  firstFailureDetails: string | undefined;
}

interface RangeLoop {
  deps: PostHocRunDeps;
  transcriber: RangeTranscriber | null;
  pass: SpeakerPass;
  tally: RangeTally;
  progress: PhaseProgress;
  rangeCount: number;
}

// A range that could not be READ leaves a marker in the transcript
// itself, on the same path as any other segment — so it reaches `.txt`,
// `.srt`, the `SessionStore` and the screen at once. A status line alone
// would not do: it is dismissible, and it is gone by the time someone
// reads the exported file and wonders why an hour is missing.
///
async function writeGap(range: PcmRange, details: string | undefined, loop: RangeLoop) {
  const { deps, tally } = loop;
  if (tally.failedRanges === 0) tally.firstFailureDetails = details;
  tally.failedRanges++;
  const marker: FinalSegment = {
    text: t("transcript.rangeGap"),
    startMs: range.startMs,
    endMs: range.endMs,
  };
  deps.onSegment?.(marker);
  // Awaited, not rethrown: same call as `importPipeline.ts`'s per-block
  // write — the await serializes this marker against the writes around
  // it so `stop()`'s drain still sees it, but a rejection here is a
  // refused write already reported through `onPersistenceFailure`, not
  // grounds to abort the rest of the run over one segment.
  await deps.transcription?.coordinator.handleFinal(marker).catch(() => {});
}

async function processRange(range: PcmRange, loop: RangeLoop): Promise<void> {
  const { transcriber, pass, progress, rangeCount } = loop;
  if (range.error) await writeGap(range, range.error.details, loop);

  // A range that decoded to nothing is counted, because "how much of this
  // recording decoded to nothing" is the one question a suspiciously short
  // transcript raises and nothing else in the run can answer.
  const empty = range.pcm.length === 0;
  if (empty && !range.error) loop.tally.emptyRanges++;

  // Made BEFORE either consumer runs: the first one to receive a buffer
  // takes ownership of it (see this file's header). Only needed when BOTH
  // consumers want this range — alone, each can have the original.
  let forDiarization: Float32Array | null = null;
  if (pass.consumer && !empty) forDiarization = transcriber ? range.pcm.slice() : range.pcm;

  // The transcriber still SEES an empty range even though there is nothing
  // to transcribe: it has to drop its overlap tail, or the next range's
  // lead-in would splice audio from before the gap onto audio from after
  // it. It early-returns on its own (`importPipeline.ts`).
  if (transcriber) {
    await transcriber.transcribeRange(range, (fraction) =>
      progress.report((range.index + fraction) / rangeCount),
    );
  }
  // The speaker consumer, unlike the transcriber, carries no per-range
  // state that an empty range has to reset — so it is simply not called.
  // A zero-length buffer is a worker round trip plus a transfer for a
  // result that cannot exist.
  if (forDiarization) {
    const pcm = forDiarization;
    await guardSpeakers(pass, (consumer) => consumer.segmentAndEmbedRange(pcm, range.startMs));
  }
  progress.report((range.index + 1) / rangeCount);
}

async function walkRanges(source: PcmRangeSource, loop: RangeLoop): Promise<void> {
  const { transcriber, pass } = loop;
  for await (const range of source.ranges()) {
    await processRange(range, loop);

    // Once neither consumer is left, the rest of the loop body is dead code
    // walking: `transcriber` is only ever absent on a speakers-only second
    // pass, and the speaker consumer may just have been switched off.
    // Without this, `for await` would keep pulling and decoding every
    // remaining range for a result nobody reads — indistinguishable from
    // "still working" (R20's watchdog concern). `break` still runs the
    // async generator's `return()`, so `source`'s teardown below is fine.
    if (!transcriber && !pass.consumer) break;
  }

  // The last range may have withheld a segment reaching its buffer's own
  // end, in case a next range would hear it whole. There is no next range
  // once the loop is done — whether by exhaustion or the `break` above —
  // so whatever is still withheld must be flushed now or it is lost.
  // Placed AFTER the loop so `break` cannot skip it.
  await transcriber?.flush();
}

/**
 * Runs one post-hoc pass over `blob`: open → per-range transcribe and/or
 * segment+embed → cluster → close. Resolves once every step (including
 * `coordinator.stop()` and the reader's dispose) has completed; rejects with
 * whichever step failed first, always having still torn both down.
 */
export async function postHocRun(blob: Blob, deps: PostHocRunDeps): Promise<PostHocRunResult> {
  let source: PcmRangeSource | undefined;
  const progress = createPhaseProgress(deps);

  try {
    progress.begin("decoding");
    source = await deps.openSource(blob, { onScanProgress: progress.report });

    progress.begin("transcribing");
    await deps.transcription?.coordinator.start(() => null);

    const pass: SpeakerPass = { consumer: deps.diarization, error: undefined };
    await guardSpeakers(pass, (consumer) => consumer.begin());

    const transcriber = deps.transcription
      ? createRangeTranscriber({
          transcribeFile: deps.transcription.transcribeFile,
          coordinator: deps.transcription.coordinator,
          onSegment: deps.onSegment,
          signal: deps.signal,
        })
      : null;

    const rangeCount = source.rangeCount;
    const tally: RangeTally = { emptyRanges: 0, failedRanges: 0, firstFailureDetails: undefined };
    const loop: RangeLoop = { deps, transcriber, pass, tally, progress, rangeCount };
    deps.onRangeCount?.(rangeCount);
    await walkRanges(source, loop);

    const timeline = await finishSpeakers(pass);
    const { emptyRanges, failedRanges, firstFailureDetails } = tally;
    return {
      rangeCount,
      timeline,
      diarizationError: pass.error,
      emptyRanges,
      failedRanges,
      ...(firstFailureDetails !== undefined ? { firstFailureDetails } : {}),
    };
  } finally {
    try {
      await deps.transcription?.coordinator.stop();
    } finally {
      await source?.dispose();
    }
  }
}
