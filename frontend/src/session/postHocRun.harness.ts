import { vi } from "vitest";
import type { PcmRange, PcmRangeSource } from "../audio/pcmRangeSource";
import type { TranscriptSegment } from "../worker/model/transcriptionEngine";
import type { ImportPipelineCoordinator } from "./importPipeline";

export const RATE = 16_000;
export const FILE = new Blob(["x"]);

export type Event =
  | "open"
  | "coordinator:start"
  | `range:${number}`
  | "coordinator:stop"
  | "dispose";

export function fakeSource(events: Event[], rangeCount: number, opts: { failAt?: number } = {}) {
  const pulls: number[] = [];
  const source: PcmRangeSource = {
    durationMs: rangeCount * 10_000,
    rangeCount,
    async *ranges(): AsyncGenerator<PcmRange, void, undefined> {
      for (let index = 0; index < rangeCount; index++) {
        if (opts.failAt === index) throw new Error(`range ${index} could not be read`);
        pulls.push(index);
        events.push(`range:${index}`);
        yield {
          index,
          startMs: index * 10_000,
          endMs: (index + 1) * 10_000,
          pcm: new Float32Array(10 * RATE),
        };
      }
    },
    dispose: vi.fn(async () => {
      events.push("dispose");
    }),
  };
  return { source, pulls };
}

export function fakeCoordinator(
  events: Event[],
  opts: { failStart?: Error } = {},
): ImportPipelineCoordinator {
  return {
    start: vi.fn(async () => {
      events.push("coordinator:start");
      if (opts.failStart) throw opts.failStart;
    }),
    handleFinal: vi.fn(async () => {}),
    stop: vi.fn(async () => {
      events.push("coordinator:stop");
    }),
  };
}

interface DepsExtra {
  transcribeFile?: (pcm: Float32Array) => Promise<TranscriptSegment[]>;
  openSource?: (
    blob: Blob,
    hooks: { onScanProgress: (fraction: number) => void },
  ) => Promise<PcmRangeSource>;
}

export function deps(
  events: Event[],
  source: PcmRangeSource,
  coordinator: ImportPipelineCoordinator,
  extra: DepsExtra = {},
) {
  const transcribeFile = vi.fn(
    extra.transcribeFile ?? (async (): Promise<TranscriptSegment[]> => []),
  );
  return {
    openSource: vi.fn(
      extra.openSource ??
        (async () => {
          events.push("open");
          return source;
        }),
    ),
    transcription: { coordinator, transcribeFile },
    transcribeFile,
  };
}
