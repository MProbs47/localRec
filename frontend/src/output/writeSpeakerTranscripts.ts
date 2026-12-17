/**
 * Writes the speaker-labeled `.txt`/`.srt` transcript through a `FileSink`,
 * once diarization + alignment have produced the whole recording's
 * `AlignedSegment[]`. A one-shot full write, not the incremental append
 * pattern (`TxtWriter`/`SrtWriter`): diarization is post-hoc, so the entire
 * content is known at once, into its own fixed output names
 * (`<base>-sprecher.txt`/`.srt`).
 *
 * Opened `{ truncate: true }`: these names are fixed, so a repeat write (a
 * re-run of "Sprecher erkennen" ("identify speakers"), or a second recording into the same
 * folder) would otherwise grow a second transcript onto the end of the
 * first — replacing is correct since this call always knows the whole
 * document.
 */
import type { AlignedSegment } from "../diarization/align";
import type { FileSink } from "./fileSink";
import {
  formatSrtWithSpeakers,
  formatTranscriptTextWithSpeakers,
  type SpeakerNameResolver,
} from "./speakerTranscript";

/** Same default as `RecordingCoordinator`'s `DEFAULT_BASE_NAME` (`session/recordingCoordinator.ts`) — kept independently here since exporting that private constant would introduce a cross-module coupling this module doesn't otherwise need. */
const DEFAULT_BASE_NAME = "transkript";

export interface WriteSpeakerTranscriptsOptions {
  /** Base file name; outputs are `<baseName>-sprecher.txt`/`.srt`. Defaults to `'transkript'`. */
  baseName?: string;
  /** Resolves a 0-based speaker index to its display name — see `speakerTranscript.ts`. Defaults to `speakerLabel` ("Sprecher N", "speaker N"). */
  speakerName?: SpeakerNameResolver;
}

const encoder = new TextEncoder();

/**
 * Writes the whole speaker-labeled transcript to `<baseName>-sprecher.txt`
 * and `<baseName>-sprecher.srt` through `sink`, each opened once and written
 * once (see file header for why this is a one-shot full write rather than an
 * incremental append), then closed.
 */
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
    // Close both handles even when a write above rejected — otherwise a
    // truncate-on-open sibling is left open with its swap uncommitted (and,
    // depending on the sink, empty), rather than reaching a definite state.
    await Promise.allSettled([txtFile.close(), srtFile.close()]);
  }
}
