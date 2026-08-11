/**
 * The one range loop in the pipeline (plan 011, KTD13), and the one pass over
 * the audio (R2). It opens a recording as a `PcmRangeSource`, walks the ranges
 * exactly once, feeds every configured consumer from that single pass, and
 * closes everything again.
 *
 * **What this replaced.** The import path decoded the blob and the speaker path
 * decoded the same blob a second time, because `runDiarization` received the
 * `Blob` rather than the PCM. Fixing only the decode would have moved the wall
 * instead of removing it, so both consumers now read from one pass.
 *
 * **Why the loop lives here and nowhere else.** Two range loops — one in the
 * import pipeline, one in the orchestrator — would mean building the first only
 * to dismantle it in the second. So `importPipeline.ts` is a per-range STEP
 * this module calls, not a driver of its own.
 *
 * **Each consumer gets its own copy of the range's PCM.** Both worker entry
 * points transfer buffer ownership (`Comlink.transfer(pcm, [pcm.buffer])` in
 * `transcribeFile` and in `segmentAndEmbedRange`), so whichever ran first would
 * leave the other a zero-length `Float32Array` — an empty transcript or an
 * empty timeline, with nothing thrown at all. The copy is made BEFORE the first
 * consumer can detach the original, and costs one extra range's worth (~38 MB
 * at 600 s) against the memory budget.
 *
 * **A meeting is a two-pass shape by design.** The record-only meeting path
 * transcribes without diarizing; speakers are asked for later, through the
 * on-demand button, which runs this module again with only the diarization
 * consumer. R2 therefore holds PER PASS, not per recording — and that second
 * pass stays within the same memory bound, because it is the same loop.
 *
 * **The single top-level `finally` is deliberate, not just tidy.** Every exit
 * path — failing to open the file, `coordinator.start()` itself failing, or a
 * range failing three hours in — still runs `coordinator.stop()` exactly once
 * and still disposes the reader. `RecordingCoordinator.stop()` is documented
 * idempotent-safe on an inactive coordinator, so calling it unconditionally
 * costs nothing where there is nothing to close, while guaranteeing that where
 * something WAS opened it is torn down: no leaked writers, no session stuck
 * `active` forever (which would surface as a bogus crash-recovery offer on the
 * next app start). The reader's dispose is nested inside its own `finally` so a
 * failing `stop()` cannot leak the input's stream readers on top of whatever
 * already went wrong.
 *
 * The failure itself is never swallowed: it propagates as this function's
 * rejection, so `App.tsx` sees one clean, coded error to show.
 */
import type { PcmRangeSource } from '../audio/pcmRangeSource';
import type { SpeakerTimeline } from '../diarization/types';
import { t } from '../i18n';
import { createRangeTranscriber, type ImportPhase, type ImportPipelineCoordinator } from './importPipeline';
import type { FinalSegment } from './recordingCoordinator';
import type { TranscriptSegment } from '../worker/model/transcriptionEngine';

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
  openSource: (blob: Blob, hooks: { onScanProgress: (fraction: number) => void }) => Promise<PcmRangeSource>;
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
}

/**
 * Runs one post-hoc pass over `blob`: open → per-range transcribe and/or
 * segment+embed → cluster → close. Resolves once every step (including
 * `coordinator.stop()` and the reader's dispose) has completed; rejects with
 * whichever step failed first, always having still torn both down.
 */
export async function postHocRun(blob: Blob, deps: PostHocRunDeps): Promise<PostHocRunResult> {
  let source: PcmRangeSource | undefined;

  // One progress channel, two phases with unrelated units — so each phase gets
  // its own sweep, and within a sweep only genuine forward movement is
  // reported. Without the filter the end of a range would report 1 twice (once
  // from the engine finishing, once from the loop closing the range) and a
  // backwards-seeking demuxer would rewind the bar, both of which read as a
  // fault rather than as progress.
  let lastReported = -1;
  const report = (fraction: number): void => {
    const clamped = Math.max(0, Math.min(1, fraction));
    if (clamped <= lastReported) return;
    lastReported = clamped;
    deps.onProgress?.(clamped);
  };
  const beginPhase = (phase: ImportPhase): void => {
    lastReported = -1;
    deps.onPhase?.(phase);
    report(0);
  };

  try {
    beginPhase('decoding');
    source = await deps.openSource(blob, { onScanProgress: report });

    beginPhase('transcribing');
    await deps.transcription?.coordinator.start(() => null);

    /**
     * SD-3, restored for the combined pass. The speaker half is an ENRICHMENT
     * of a transcript, so its failure must cost the speakers and nothing else —
     * the transcription half stays fatal, because without it there is no output
     * at all. Before this, one rejection from the diarization worker three
     * hours into a run rejected the whole pass, and `App.tsx`'s `.catch` threw
     * away a transcript that had already been written to disk and shown on
     * screen. `runDiarization` had this containment for the meeting path from
     * the start; the ranged import path bypassed it by driving the consumer
     * directly.
     *
     * Once it has failed the consumer is switched OFF for the rest of the run,
     * not retried per range: a worker whose ORT session died answers every
     * later range the same way, and the retries would cost the whole remaining
     * runtime to arrive at the same result.
     */
    let diarization = deps.diarization;
    let diarizationError: unknown;
    const guardDiarization = async (step: () => Promise<void>): Promise<void> => {
      try {
        await step();
      } catch (error) {
        diarizationError = error;
        diarization = undefined;
      }
    };

    if (diarization) await guardDiarization(() => diarization!.begin());

    const transcriber =
      deps.transcription
        ? createRangeTranscriber({
            transcribeFile: deps.transcription.transcribeFile,
            coordinator: deps.transcription.coordinator,
            onSegment: deps.onSegment,
            signal: deps.signal,
          })
        : null;

    const rangeCount = source.rangeCount;
    let emptyRanges = 0;
    let failedRanges = 0;
    deps.onRangeCount?.(rangeCount);
    for await (const range of source.ranges()) {
      // A range that could not be READ leaves a marker in the transcript
      // itself, on the same path as any other segment — so it reaches `.txt`,
      // `.srt`, the `SessionStore` and the screen at once. A status line alone
      // would not do: it is dismissible, and it is gone by the time someone
      // reads the exported file and wonders why an hour is missing.
      if (range.error) {
        failedRanges++;
        const marker: FinalSegment = {
          text: t('transcript.rangeGap'),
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

      // A range that decoded to nothing is counted, because "how much of this
      // recording decoded to nothing" is the one question a suspiciously short
      // transcript raises and nothing else in the run can answer.
      const empty = range.pcm.length === 0;
      if (empty && !range.error) emptyRanges++;

      // Made BEFORE either consumer runs: the first one to receive a buffer
      // takes ownership of it (see this file's header). Only needed when BOTH
      // consumers want this range — alone, each can have the original.
      let forDiarization: Float32Array | null = null;
      if (diarization && !empty) forDiarization = transcriber ? range.pcm.slice() : range.pcm;

      // The transcriber still SEES an empty range even though there is nothing
      // to transcribe: it has to drop its overlap tail, or the next range's
      // lead-in would splice audio from before the gap onto audio from after
      // it. It early-returns on its own (`importPipeline.ts`).
      if (transcriber) {
        await transcriber.transcribeRange(range, (fraction) => report((range.index + fraction) / rangeCount));
      }
      // The speaker consumer, unlike the transcriber, carries no per-range
      // state that an empty range has to reset — so it is simply not called.
      // A zero-length buffer is a worker round trip plus a transfer for a
      // result that cannot exist.
      if (diarization && forDiarization) {
        const pcm = forDiarization;
        const consumer = diarization;
        await guardDiarization(() => consumer.segmentAndEmbedRange(pcm, range.startMs));
      }
      report((range.index + 1) / rangeCount);

      // Once neither consumer is left, the rest of the loop body is dead code
      // walking: `transcriber` is only ever absent on a speakers-only second
      // pass, and `diarization` was just switched off above by
      // `guardDiarization` (there is no third consumer to still be running).
      // Without this, `for await` would keep pulling and decoding every
      // remaining range through mediabunny/WebCodecs for a result nobody
      // reads — and from outside, that decode time is indistinguishable from
      // "the run is still working", which is exactly the frozen-progress
      // symptom R20's watchdog work exists to prevent. Breaking out of a
      // `for await` calls the async generator's `return()`, so `source`'s
      // teardown still runs normally in the `finally` below.
      if (!transcriber && !diarization) break;
    }

    // C1(c): the last range may have withheld a segment reaching its
    // buffer's own end, in case a next range would hear it whole (Block C).
    // There is no next range once the loop above is done with — whether it
    // ran out of ranges or exited early via the `break` just above — so
    // whatever is still withheld is as complete as it will ever get and must
    // be flushed now, or it is lost rather than merely truncated. Placed
    // AFTER the loop, not at the loop body's own end, precisely so the
    // `break` cannot skip it.
    await transcriber?.flush();

    // Cluster once, after the last range (KTD6).
    let timeline: SpeakerTimeline | null = null;
    if (diarization) {
      const consumer = diarization;
      await guardDiarization(async () => {
        timeline = await consumer.finish();
      });
    }
    return { rangeCount, timeline, diarizationError, emptyRanges, failedRanges };
  } finally {
    try {
      await deps.transcription?.coordinator.stop();
    } finally {
      await source?.dispose();
    }
  }
}
