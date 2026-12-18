import type { ImportPhase } from "./importPipeline";
import { type AnnotationState, INITIAL_ANNOTATION } from "./speakerStage";

export interface SessionSnapshot {
  readonly busy: boolean;
  /** `'finished'` covers a stopped recording and a finished import; `'failed'` is only an unreadable import. */
  readonly phase: "idle" | "recording" | "processing" | "finished" | "failed";
  readonly finalizing: boolean;
  /** True once saving the transcript to disk has failed in this session. */
  readonly saveFailed: boolean;
  readonly processing: {
    /** Which import step is running. No progress fraction: Whisper reports only 0→1, so a percentage bar would sit at 0% and read as hung. */
    readonly phase: ImportPhase;
  };
  readonly output: {
    readonly chosen: boolean;
    readonly name: string | null;
    readonly isFallback: boolean;
  };
  readonly annotation: AnnotationState;
}

export const INITIAL_SNAPSHOT: SessionSnapshot = {
  busy: false,
  phase: "idle",
  finalizing: false,
  saveFailed: false,
  processing: { phase: "decoding" },
  output: { chosen: false, name: null, isFallback: false },
  annotation: INITIAL_ANNOTATION,
};
