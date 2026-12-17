/**
 * The one range loop and the one pass over the audio (R2): every consumer is fed from a single walk.
 * The top-level `finally` runs `coordinator.stop()` and the reader's dispose on every exit path.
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

/** The speaker half of a pass; omit for a transcript-only pass. */
export interface RangeDiarizationConsumer {
  begin(): Promise<void>;
  segmentAndEmbedRange(pcm: Float32Array, rangeStartMs: number): Promise<void>;
  /** Clusters every accumulated range at once (KTD6). */
  finish(): Promise<SpeakerTimeline>;
}

export interface PostHocRunDeps {
  /** Rejections (unsupported codec, no audio track, empty file) surface as-is. */
  openSource: (
    blob: Blob,
    hooks: { onScanProgress: (fraction: number) => void },
  ) => Promise<PcmRangeSource>;
  /** Paired so a transcriber without a coordinator (or the reverse) is unspeakable; omitted for a speakers-only second pass, which must not reopen the session. */
  transcription?: {
    coordinator: ImportPipelineCoordinator;
    transcribeFile: (
      pcm: Float32Array,
      opts?: { onProgress?: (fraction: number) => void; signal?: AbortSignal },
    ) => Promise<TranscriptSegment[]>;
  };
  /** Includes the gap markers of failed ranges, so it is not part of `transcription`: a pass with no transcriber still produces them. */
  onSegment?: (segment: FinalSegment) => void;
  diarization?: RangeDiarizationConsumer;
  onPhase?: (phase: ImportPhase) => void;
  /** 0..1, monotonic, reaching 1 once per phase: one sweep PER PHASE, because the phases have unrelated units. */
  onProgress?: (fraction: number) => void;
  signal?: AbortSignal;
  onRangeCount?: (rangeCount: number) => void;
}

export interface PostHocRunResult {
  rangeCount: number;
  timeline: SpeakerTimeline | null;
  /** `timeline === null && diarizationError` is the one shape meaning "transcript fine, speakers not". */
  diarizationError?: unknown;
  /** Ranges that decoded to nothing; counts only ranges walked, so it stops at the early `break` in `walkRanges`. */
  emptyRanges: number;
  /** Ranges that could not be READ (each also leaves a transcript marker); stops at the same early break. */
  failedRanges: number;
  firstFailureDetails?: string;
}

interface PhaseProgress {
  report: (fraction: number) => void;
  begin: (phase: ImportPhase) => void;
}

/** Only forward movement is reported: a range end would report 1 twice and a backwards-seeking demuxer would rewind the bar. */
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

interface SpeakerHalf {
  consumer: RangeDiarizationConsumer | undefined;
  error: unknown;
}

/** SD-3: a failed speaker half costs only the speakers; the consumer is switched OFF for the rest of the run, not retried per range. */
async function guardSpeakers(
  speakers: SpeakerHalf,
  step: (consumer: RangeDiarizationConsumer) => Promise<void>,
): Promise<void> {
  if (!speakers.consumer) return;
  try {
    await step(speakers.consumer);
  } catch (error) {
    speakers.error = error;
    speakers.consumer = undefined;
  }
}

async function finishSpeakers(speakers: SpeakerHalf): Promise<SpeakerTimeline | null> {
  let timeline: SpeakerTimeline | null = null;
  await guardSpeakers(speakers, async (consumer) => {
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
  speakers: SpeakerHalf;
  tally: RangeTally;
  progress: PhaseProgress;
  rangeCount: number;
}

/** The marker travels the ordinary segment path, so the gap reaches `.txt`/`.srt`, the store and the screen (not only a dismissible status line). */
async function writeGap(range: PcmRange, loop: RangeLoop): Promise<void> {
  const { deps, tally } = loop;
  if (tally.failedRanges === 0) tally.firstFailureDetails = range.error?.details;
  tally.failedRanges++;
  const marker: FinalSegment = {
    text: t("transcript.rangeGap"),
    startMs: range.startMs,
    endMs: range.endMs,
  };
  deps.onSegment?.(marker);
  // Awaited to serialize against `stop()`'s drain; a refused write is already reported via `onPersistenceFailure`.
  await deps.transcription?.coordinator.handleFinal(marker).catch(() => {});
}

async function processRange(range: PcmRange, loop: RangeLoop): Promise<void> {
  const { transcriber, speakers, progress, rangeCount } = loop;
  if (range.error) await writeGap(range, loop);

  const empty = range.pcm.length === 0;
  if (empty && !range.error) loop.tally.emptyRanges++;

  // BEFORE either consumer runs: the first to receive a buffer takes ownership of it.
  let forDiarization: Float32Array | null = null;
  if (speakers.consumer && !empty) forDiarization = transcriber ? range.pcm.slice() : range.pcm;

  // The transcriber still SEES an empty range: it must drop its overlap tail.
  if (transcriber) {
    await transcriber.transcribeRange(range, (fraction) =>
      progress.report((range.index + fraction) / rangeCount),
    );
  }
  // The speaker consumer keeps no per-range state, so an empty range is not worth a worker round trip.
  if (forDiarization) {
    const pcm = forDiarization;
    await guardSpeakers(speakers, (consumer) => consumer.segmentAndEmbedRange(pcm, range.startMs));
  }
  progress.report((range.index + 1) / rangeCount);
}

async function walkRanges(source: PcmRangeSource, loop: RangeLoop): Promise<void> {
  const { transcriber, speakers } = loop;
  for await (const range of source.ranges()) {
    await processRange(range, loop);

    // Nothing left to feed: stop decoding ranges nobody reads (R20 watchdog). `break` still runs the generator's `return()`.
    if (!transcriber && !speakers.consumer) break;
  }

  // AFTER the loop so `break` cannot skip it: the last range's withheld segment is lost unless flushed.
  await transcriber?.flush();
}

/** Rejects with whichever step failed first, always having torn both coordinator and reader down. */
export async function postHocRun(blob: Blob, deps: PostHocRunDeps): Promise<PostHocRunResult> {
  let source: PcmRangeSource | undefined;
  const progress = createPhaseProgress(deps);

  try {
    progress.begin("decoding");
    source = await deps.openSource(blob, { onScanProgress: progress.report });

    progress.begin("transcribing");
    await deps.transcription?.coordinator.start(() => null);

    const speakers: SpeakerHalf = { consumer: deps.diarization, error: undefined };
    await guardSpeakers(speakers, (consumer) => consumer.begin());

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
    const loop: RangeLoop = { deps, transcriber, speakers, tally, progress, rangeCount };
    deps.onRangeCount?.(rangeCount);
    await walkRanges(source, loop);

    const timeline = await finishSpeakers(speakers);
    const { emptyRanges, failedRanges, firstFailureDetails } = tally;
    return {
      rangeCount,
      timeline,
      diarizationError: speakers.error,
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
