/**
 * One range in, its new segments routed out; `postHocRun.ts` drives it per range.
 * Seams (lead-in, dedup, defer window): `rangeWindowing.ts`, ADR-0009.
 * Reuses `RecordingCoordinator` instead of a parallel writer path: ADR-0009.
 * `signal` is forwarded to `transcribeFile`, which has no mid-call cancellation,
 * so it is honoured once per range, before the call starts.
 */

import type { PcmRange } from "../audio/pcmRangeSource";
import type { TranscriptSegment } from "../worker/model/transcriptionEngine";
import { DEFAULT_OVERLAP_MS, DEFAULT_SAMPLE_RATE } from "./liveBlockDriver";
import { commitSegments, offsetSegments, overlapTail, withLeadIn } from "./rangeWindowing";
import type { FinalSegment } from "./recordingCoordinator";

/** C2: tolerance for "contiguous with the previous range"; the 1 ms rationale is in ADR-0009. */
const CONTIGUOUS_TOLERANCE_MS = 1;

export type ImportPhase = "decoding" | "transcribing";

export interface ImportPipelineCoordinator {
  start(startRecorder: () => null): Promise<void>;
  stop(): Promise<void>;
  handleFinal(segment: FinalSegment): Promise<void>;
}

export interface RangeTranscriberDeps {
  transcribeFile: (
    pcm: Float32Array,
    opts?: { onProgress?: (fraction: number) => void; signal?: AbortSignal },
  ) => Promise<TranscriptSegment[]>;
  coordinator: Pick<ImportPipelineCoordinator, "handleFinal">;
  onSegment?: (segment: FinalSegment) => void;
  overlapMs?: number;
  sampleRate?: number;
  signal?: AbortSignal;
}

export interface RangeTranscriber {
  transcribeRange(range: PcmRange, onProgress?: (fraction: number) => void): Promise<void>;
  /** C1(c): the caller MUST call this once after the last range, or the withheld final segment is lost. */
  flush(): Promise<void>;
}

function seamGeometry(
  range: PcmRange,
  overlapMs: number,
  sampleRate: number,
): { nextTail: Float32Array; nextTailEndMs: number; cutMs: number; leadInStartMs: number } {
  const nextTail = overlapTail(range.pcm, overlapMs, sampleRate);
  const nextTailEndMs = range.startMs + (range.pcm.length / sampleRate) * 1000;
  // Lead-in shifts start and length equally, so the buffer ends where the range does: that is the C1(a) cut point.
  const cutMs = nextTailEndMs;
  // From `nextTail`'s real length: `overlapTail` clamps, so a short range yields a shorter tail.
  const leadInStartMs = nextTailEndMs - (nextTail.length / sampleRate) * 1000;
  return { nextTail, nextTailEndMs, cutMs, leadInStartMs };
}

async function emitSegment(deps: RangeTranscriberDeps, segment: FinalSegment): Promise<void> {
  deps.onSegment?.(segment);
  // Awaited so `stop()`'s drain sees every write in order. A refused write is already
  // reported via `onPersistenceFailure`; it must not end the run (same as the live path).
  await deps.coordinator.handleFinal(segment).catch(() => {});
}

interface TranscriberState {
  tail: Float32Array;
  committedUntilMs: number;
  tailEndMs: number;
  /** C1(b): segments withheld by the defer window; resolved one range later (ADR-0009). */
  pending: FinalSegment[];
}

/** Emits and clears `state.pending` when nobody is left to re-hear it; `committedUntilMs` advances so a stray later duplicate still dedups. */
async function emitPending(deps: RangeTranscriberDeps, state: TranscriberState): Promise<void> {
  for (const segment of state.pending) {
    await emitSegment(deps, segment);
    if (segment.endMs > state.committedUntilMs) state.committedUntilMs = segment.endMs;
  }
  state.pending = [];
}

/** Pure; the lead-in IS the withheld segment's audio, so the withheld copy is discarded, not emitted twice. */
function takeLeadIn(state: TranscriberState, range: PcmRange): Float32Array {
  return Math.abs(range.startMs - state.tailEndMs) < CONTIGUOUS_TOLERANCE_MS
    ? state.tail
    : new Float32Array(0);
}

export function createRangeTranscriber(deps: RangeTranscriberDeps): RangeTranscriber {
  const overlapMs = deps.overlapMs ?? DEFAULT_OVERLAP_MS;
  const sampleRate = deps.sampleRate ?? DEFAULT_SAMPLE_RATE;

  const state: TranscriberState = {
    tail: new Float32Array(0),
    committedUntilMs: 0,
    tailEndMs: 0,
    pending: [],
  };

  return {
    async transcribeRange(range: PcmRange, onProgress?: (fraction: number) => void): Promise<void> {
      if (range.pcm.length === 0) {
        // Neighbours are no longer adjacent: no lead-in, and nobody will re-hear a withheld segment.
        await emitPending(deps, state);
        state.tail = new Float32Array(0);
        onProgress?.(1);
        return;
      }

      const leadIn = takeLeadIn(state, range);
      if (leadIn.length > 0) state.pending = [];
      else await emitPending(deps, state);

      const buffer = withLeadIn(leadIn, range.pcm);
      const bufferStartMs = range.startMs - (leadIn.length / sampleRate) * 1000;

      // BEFORE the engine call: `transcribeFile` transfers the buffer, which with no lead-in IS
      // `range.pcm`; reading the tail afterwards would hand the next range an empty lead-in.
      const seam = seamGeometry(range, overlapMs, sampleRate);

      const local = await deps.transcribeFile(buffer, { onProgress, signal: deps.signal });
      const global = offsetSegments(local, bufferStartMs);
      const committed = commitSegments(global, state.committedUntilMs, seam);
      state.committedUntilMs = committed.committedUntilMs;

      for (const block of committed.blocks) {
        await emitSegment(deps, block);
      }

      state.pending = committed.deferred;
      state.tail = seam.nextTail;
      state.tailEndMs = seam.nextTailEndMs;
    },

    async flush(): Promise<void> {
      await emitPending(deps, state);
    },
  };
}
