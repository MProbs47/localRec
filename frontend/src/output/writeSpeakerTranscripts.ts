/** One-shot full write (diarization is post-hoc). Fixed names, so `truncate: true`: a repeat write must replace, not append. */
import type { AlignedSegment } from "../diarization/align";
import type { FileSink } from "./fileSink";
import {
  formatSrtWithSpeakers,
  formatTranscriptTextWithSpeakers,
  type SpeakerNameResolver,
} from "./speakerTranscript";

/** Duplicates `session/recordingCoordinator.ts`'s `DEFAULT_BASE_NAME` (importing it would couple the modules); keep in sync. */
const DEFAULT_BASE_NAME = "transkript";

export interface WriteSpeakerTranscriptsOptions {
  baseName?: string;
  speakerName?: SpeakerNameResolver;
}

const encoder = new TextEncoder();

export async function writeSpeakerTranscripts(
  sink: FileSink,
  segments: readonly AlignedSegment[],
  options: WriteSpeakerTranscriptsOptions = {},
): Promise<void> {
  const base = options.baseName ?? DEFAULT_BASE_NAME;

  const [txtFile, srtFile] = await Promise.all([
    sink.openFile(`${base}-sprecher.txt`, { truncate: true }),
    sink.openFile(`${base}-sprecher.srt`, { truncate: true }),
  ]);

  try {
    const txt = formatTranscriptTextWithSpeakers(segments, options.speakerName);
    const srt = formatSrtWithSpeakers(segments, options.speakerName);

    await txtFile.append(encoder.encode(txt));
    await srtFile.append(encoder.encode(srt));
  } finally {
    // Close both even when a write rejected: a truncated sibling must not stay open uncommitted.
    await Promise.allSettled([txtFile.close(), srtFile.close()]);
  }
}
