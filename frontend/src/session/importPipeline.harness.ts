import { vi } from "vitest";
import type { PcmRange } from "../audio/pcmRangeSource";
import type { ImportPipelineCoordinator } from "./importPipeline";
import { DEFAULT_SAMPLE_RATE } from "./liveBlockDriver";
import type { FinalSegment } from "./recordingCoordinator";

export const RATE = DEFAULT_SAMPLE_RATE;

/** A range of `seconds` at 16 kHz, starting at `startMs` on the recording's clock. */
export function range(index: number, startMs: number, seconds: number): PcmRange {
  return {
    index,
    startMs,
    endMs: startMs + seconds * 1000,
    pcm: new Float32Array(Math.round(seconds * RATE)),
  };
}

export function recordingCoordinator() {
  const written: FinalSegment[] = [];
  const coordinator: Pick<ImportPipelineCoordinator, "handleFinal"> = {
    handleFinal: vi.fn(async (segment: FinalSegment) => {
      written.push(segment);
    }),
  };
  return { coordinator, written };
}
