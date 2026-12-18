import type { AudioDecodeError } from "./audioDecode";
import {
  type AudioTrackLike,
  type MediaInputLike,
  type OpenFileRangeSourceOptions,
  openFileRangeSource,
} from "./fileRangeReader";
import { type DecodedSampleLike, type PcmRange, TARGET_SAMPLE_RATE } from "./pcmRangeSource";

/** An mp4 head: `....ftypisom`, enough for the sniffer to name the container. */
export function mp4Head(totalBytes: number): Uint8Array {
  const bytes = new Uint8Array(totalBytes);
  bytes.set([0, 0, 0, 0x18], 0);
  bytes.set(
    [..."ftypisom"].map((c) => c.charCodeAt(0)),
    4,
  );
  return bytes;
}

export function fakeTrack(overrides: Partial<AudioTrackLike> = {}): AudioTrackLike {
  return {
    codec: "aac",
    getNumberOfChannels: async () => 2,
    getSampleRate: async () => 44100,
    computeDuration: async () => 30,
    canDecode: async () => true,
    getCodecParameterString: async () => "mp4a.40.2",
    ...overrides,
  };
}

export function fakeInput(track: AudioTrackLike | null, overrides: Partial<MediaInputLike> = {}) {
  const disposed = { count: 0 };
  const input: MediaInputLike = {
    getPrimaryAudioTrack: async () => track,
    dispose: async () => {
      disposed.count += 1;
    },
    ...overrides,
  };
  return { input, disposed };
}

/** Packets covering `[0, durationSec)` at 16 kHz, so `resampleLinear` is a passthrough. */
export function sampleReader(
  durationSec: number,
  frameValue: (globalFrame: number) => number = (g) => g,
) {
  const closed = { count: 0 };
  const totalFrames = Math.round(durationSec * TARGET_SAMPLE_RATE);
  const read = async function* (
    startSec: number,
    endSec: number,
  ): AsyncIterable<DecodedSampleLike> {
    const packetFrames = 1024;
    for (let at = 0; at < totalFrames; at += packetFrames) {
      const frames = Math.min(packetFrames, totalFrames - at);
      if (at + frames <= startSec * TARGET_SAMPLE_RATE) continue;
      if (at >= endSec * TARGET_SAMPLE_RATE) break;
      yield {
        timestamp: at / TARGET_SAMPLE_RATE,
        sampleRate: TARGET_SAMPLE_RATE,
        numberOfFrames: frames,
        numberOfChannels: 1,
        allocationSize: () => frames * 4,
        copyTo(destination) {
          for (let i = 0; i < frames; i++) destination[i] = frameValue(at + i);
        },
        close() {
          closed.count += 1;
        },
      };
    }
  };
  return { read, closed };
}

export async function open(file: Blob, options: OpenFileRangeSourceOptions) {
  return openFileRangeSource(file, options);
}

export async function collect(source: AsyncIterable<PcmRange>): Promise<PcmRange[]> {
  const out: PcmRange[] = [];
  for await (const range of source) out.push(range);
  return out;
}

export const smallMp4 = new Blob([mp4Head(64) as unknown as BlobPart]);

/** A `diagnose` that records every failure it is asked about and answers with a fixed report. */
export function recordingDiagnose() {
  const failures: { code: string; cause?: unknown; notes: string[] }[] = [];
  const diagnose = async (
    _blob: Blob,
    failure: { code: string; cause?: unknown; container?: { notes: string[] } },
  ) => {
    failures.push({
      code: failure.code,
      cause: failure.cause,
      notes: [...(failure.container?.notes ?? [])],
    });
    return "the report";
  };
  return { diagnose, failures };
}

export async function failureOf(input: MediaInputLike, options: OpenFileRangeSourceOptions = {}) {
  return (await open(smallMp4, { openInput: () => input, ...options }).catch(
    (e: unknown) => e,
  )) as AudioDecodeError;
}
