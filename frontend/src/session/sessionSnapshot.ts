import type { ImportPhase } from "./importPipeline";
import { type AnnotationState, INITIAL_ANNOTATION } from "./speakerStage";

export interface SessionSnapshot {
  readonly busy: boolean;
  /** `'finished'` covers a stopped recording and a finished import; `'failed'` is only an unreadable import. */
  readonly phase: "idle" | "recording" | "processing" | "finished" | "failed";
  readonly finalizing: boolean;
  /** True once a write failed in this Run (transcript, audio or speaker files). */
  readonly saveFailed: boolean;
  readonly processing: {
    /** Which import step is running. */
    readonly phase: ImportPhase;
    /** Completed Ranges of N, from the pass's own callbacks; absent until the count is known. No fraction bar: Whisper reports only 0→1 within a Range. */
    readonly ranges?: { readonly done: number; readonly total: number } | null;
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
