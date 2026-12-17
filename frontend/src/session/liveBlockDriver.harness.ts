import type { TranscriptSegment } from "../worker/model/transcriptionEngine";
import { LiveBlockDriver, type LiveBlockDriverDeps } from "./liveBlockDriver";
import type { FinalSegment } from "./recordingCoordinator";

export function makePcm(length: number): Float32Array {
  const pcm = new Float32Array(length);
  for (let i = 0; i < length; i++) pcm[i] = i;
  return pcm;
}

/** A fake "Whisper": splits whatever window it is handed into fixed-size local segments, so driver-level coverage/offset behavior can be verified without any real model. */
export function makeSegmentingTranscribe(segmentMs: number) {
  return async (pcm: Float32Array): Promise<TranscriptSegment[]> => {
    const segments: TranscriptSegment[] = [];
    for (let start = 0; start < pcm.length; start += segmentMs) {
      const end = Math.min(start + segmentMs, pcm.length);
      segments.push({ text: `seg${start}-${end}`, startMs: start, endMs: end });
    }
    return segments;
  };
}

/** A fake "Whisper" that returns one scripted response per call (by call order), repeating the last one if called more times than scripted — for hand-crafted overlap scenarios. */
export function scriptedTranscribe(responses: TranscriptSegment[][]) {
  let call = 0;
  return async (): Promise<TranscriptSegment[]> => {
    const response = responses[Math.min(call, responses.length - 1)];
    call++;
    return response;
  };
}

export function makeHarness(
  overrides: Partial<Pick<LiveBlockDriverDeps, "windowMs" | "overlapMs" | "sampleRate">> & {
    transcribe?: (pcm: Float32Array) => Promise<TranscriptSegment[]>;
  } = {},
) {
  const ticks: Array<() => void> = [];
  const blocks: FinalSegment[] = [];
  const transcribeCalls: Float32Array[] = [];
  const transcribeImpl = overrides.transcribe ?? (async () => []);

  const driver = new LiveBlockDriver({
    transcribe: async (pcm) => {
      transcribeCalls.push(pcm);
      return transcribeImpl(pcm);
    },
    emitBlock: (block) => blocks.push(block),
    sampleRate: overrides.sampleRate,
    windowMs: overrides.windowMs,
    overlapMs: overrides.overlapMs,
    setIntervalImpl: (fn) => {
      ticks.push(fn);
      return ticks.length;
    },
    clearIntervalImpl: () => {},
  });

  return { driver, ticks, blocks, transcribeCalls };
}
