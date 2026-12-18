import type { PcmRangeSource } from "../audio/pcmRangeSource";
import { type Problem, type ProblemCode, problemOf } from "../diagnostics/problem";
import type { AlignedSegment, TimedTextSegment } from "../diarization/align";
import type { Diarizer } from "../engine/engine";
import type { FileSink } from "../output/fileSink";
import { writeSpeakerTranscripts } from "../output/writeSpeakerTranscripts";
import {
  type DiarizationRunResult,
  diarizationFallback,
  diarizationResult,
  resolveFinishOptions,
  runDiarization,
} from "./diarizationRun";
import type { PostHocRunDeps, PostHocRunResult, RangeDiarizationConsumer } from "./postHocRun";
import { createRangeDiarizationConsumer } from "./rangeDiarizationConsumer";

/** `aligned` is non-null only once a pass succeeded; `'skipped'` is the graceful outcome, reported via `DIARIZATION_SKIPPED`. */
export interface AnnotationState {
  readonly status: "idle" | "running" | "done" | "skipped";
  readonly aligned: AlignedSegment[] | null;
  readonly canRun: boolean;
  /** The user-stated count; `null` = automatic. */
  readonly speakerCount: number | null;
  readonly ranges: { readonly done: number; readonly total: number } | null;
}

/** Opaque, only ever compared for equality; the run-token decision is in ADR-0009. */
export type RunToken = string;

class StaleRunError extends Error {
  constructor(token: RunToken, current: RunToken) {
    super(
      `the speaker pass of ${token} tried to touch the session, which is on ${current} — ` +
        "a newer recording or import has replaced it. The stale pass is discarded rather than applied.",
    );
    this.name = "StaleRunError";
  }
}

/** The single definition of the reset, used by `begin()` and the controller's initial snapshot. */
export const INITIAL_ANNOTATION: AnnotationState = {
  status: "idle",
  aligned: null,
  canRun: false,
  speakerCount: null,
  ranges: null,
};

interface SpeakerStageHost {
  runToken(): RunToken;
  annotation(): AnnotationState;
  publish(annotation: AnnotationState): void;
  sink(): FileSink | null;
  baseName(): string | null;
  transcript(): TimedTextSegment[];
  diarizer(): Diarizer;
  onProblem(problem: Problem): void;
  reportGaps(pass: PostHocRunResult): void;
  clearProblem(code: ProblemCode): void;
  runPass(blob: Blob, deps: PostHocRunDeps): Promise<PostHocRunResult>;
  openSource(blob: Blob): Promise<PcmRangeSource>;
}

export class SpeakerStage {
  readonly #host: SpeakerStageHost;
  #pendingAnnotation: Blob | null = null;

  /** SD-2: keyed by 0-based speaker index, reset per run in `begin()`: a rename never survives into a new Recording. */
  #speakerNames = new Map<number, string>();

  constructor(host: SpeakerStageHost) {
    this.#host = host;
  }

  begin(): void {
    this.#pendingAnnotation = null;
    this.#speakerNames = new Map();
    this.#host.clearProblem("DIARIZATION_SKIPPED");
    this.#publishAnnotation(INITIAL_ANNOTATION);
  }

  /** Resets the stage WITHOUT beginning a run: for an import whose pass failed. */
  clearAnnotation(token: RunToken): void {
    try {
      this.#forCurrentRun(token, () => {
        this.#pendingAnnotation = null;
        this.#host.clearProblem("DIARIZATION_SKIPPED");
        this.#publishAnnotation(INITIAL_ANNOTATION);
      });
    } catch (error) {
      this.#discardIfSuperseded(error);
    }
  }

  /** The ONE generation check: every side effect of a speaker pass goes through here; `effect` is synchronous so nothing moves between check and write. */
  #forCurrentRun<T>(token: RunToken, effect: () => T): T {
    if (token !== this.#host.runToken()) throw new StaleRunError(token, this.#host.runToken());
    return effect();
  }

  /** Unguarded: the caller handles staleness. */
  #publishAnnotation(patch: Partial<AnnotationState>): void {
    this.#host.publish({ ...this.#host.annotation(), ...patch });
  }

  #setAnnotation(token: RunToken, patch: Partial<AnnotationState>): void {
    this.#forCurrentRun(token, () => this.#publishAnnotation(patch));
  }

  /** A superseded pass is absorbed silently; anything else rethrows. */
  #discardIfSuperseded(error: unknown): void {
    if (!(error instanceof StaleRunError)) throw error;
  }

  /** Absorbs `StaleRunError` here: thrown into `postHocRun`'s range loop it would count as a failed range. */
  #reportAnnotationRanges(token: RunToken, ranges: AnnotationState["ranges"]): void {
    try {
      this.#setAnnotation(token, { ranges });
    } catch (error) {
      this.#discardIfSuperseded(error);
    }
  }

  /** `ANNOTATION_BUSY`: one ORT session cannot serve two passes. `begin()` resets `annotation.status` per Run, so a replaced Run no longer blocks a new pass; the run token, not the flag, decides whose writes land. */
  async annotate(): Promise<void> {
    if (this.#host.annotation().status === "running") {
      this.#host.onProblem(problemOf("ANNOTATION_BUSY"));
      return;
    }
    const audio = this.#pendingAnnotation;
    if (audio === null) return;
    await this.#runAnnotation(audio, this.#host.annotation().speakerCount);
  }

  setSpeakerCount(count: number | null): void {
    // No token guard: a synchronous UI intent, not a step of a long-running pass.
    this.#publishAnnotation({ speakerCount: count });
  }

  /** `undefined` defers to the output layer's default label: `src/session/` imports no UI copy (`trust/i18nBoundary.ts`). */
  #speakerNameResolver = (speaker: number): string | undefined => this.#speakerNames.get(speaker);

  /** SD-2: rewrites the already-exported `-sprecher.*` files in place (`{ truncate: true }`); fire-and-forget, run-token guarded. */
  renameSpeaker(speaker: number, name: string): void {
    this.#speakerNames.set(speaker, name);
    // Single-flight, latest-wins: overlapping truncating rewrites would let an OLDER write commit last.
    this.#speakerRewriteToken = this.#host.runToken();
    if (this.#speakerRewriteInFlight) {
      this.#speakerRewriteQueued = true;
      return;
    }
    this.#speakerRewriteInFlight = true;
    this.#speakerRewrite = (async () => {
      try {
        do {
          this.#speakerRewriteQueued = false;
          await this.#rewriteSpeakerTranscripts(this.#speakerRewriteToken);
        } while (this.#speakerRewriteQueued);
      } finally {
        this.#speakerRewriteInFlight = false;
      }
    })();
  }

  /** Settles once the in-flight rewrite loop is done; never rejects (`#rewriteSpeakerTranscripts` handles its own errors). */
  rewriteSettled(): Promise<void> {
    return this.#speakerRewrite;
  }

  #speakerRewrite: Promise<void> = Promise.resolve();
  #speakerRewriteInFlight = false;
  #speakerRewriteQueued = false;
  #speakerRewriteToken: RunToken = "";

  async #rewriteSpeakerTranscripts(token: RunToken): Promise<void> {
    try {
      // Guards the controller's own contract rather than a reachable UI state: `SpeakerView` mounts only once `aligned` is set.
      const aligned = this.#forCurrentRun(token, () => this.#host.annotation().aligned);
      if (!aligned) return;
      const sink = this.#host.sink();
      const base = this.#host.baseName();
      if (!sink || !base) return;
      await this.#forCurrentRun(token, () =>
        writeSpeakerTranscripts(sink, base, aligned, { speakerName: this.#speakerNameResolver }),
      );
      // Re-checked after the write's await: a run begun during it must not own this stale rewrite.
      this.#assertCurrentRun(token);
    } catch (error) {
      if (error instanceof StaleRunError) {
        this.#discardIfSuperseded(error);
        return;
      }
      this.#host.onProblem(problemOf("TRANSCRIPT_WRITE_FAILED"));
    }
  }

  #assertCurrentRun(token: RunToken): void {
    this.#forCurrentRun(token, () => {});
  }

  /** The meeting/live second pass: same ranged loop, speaker consumer only. */
  async #runAnnotation(audio: Blob, knownSpeakerCount: number | null): Promise<void> {
    const token = this.#host.runToken();
    const segments = this.#host.transcript();
    if (segments.length === 0) {
      this.#setAnnotation(token, { status: "skipped" });
      return;
    }

    this.#setAnnotation(token, { status: "running", ranges: null });
    this.#host.clearProblem("DIARIZATION_SKIPPED");
    const diarizer = this.#host.diarizer();
    const result = await runDiarization(
      { segments, knownSpeakerCount: knownSpeakerCount ?? undefined },
      {
        initialize: () => diarizer.initialize(),
        runPass: async (finishOptions) => {
          const pass = await this.#host.runPass(audio, {
            openSource: (source) => this.#host.openSource(source),
            // No `prepare`: `runDiarization` already loaded the models.
            diarization: createRangeDiarizationConsumer(diarizer, {
              finishOptions,
              onRangeDone: (done) => {
                const ranges = this.#host.annotation().ranges;
                this.#reportAnnotationRanges(token, ranges ? { ...ranges, done } : null);
              },
            }),
            onRangeCount: (total) => this.#reportAnnotationRanges(token, { done: 0, total }),
          });
          // Guarded: a superseded token's gap counts must not land on the new screen.
          this.#forCurrentRun(token, () => this.#host.reportGaps(pass));
          // Rethrown so `runDiarization`'s catch builds the fallback.
          if (pass.diarizationError) throw pass.diarizationError;
          return pass.timeline ?? [];
        },
      },
    );

    await this.#applyAnnotation(result, token);
  }

  async #applyAnnotation(result: DiarizationRunResult, token: RunToken): Promise<void> {
    try {
      if (!result.diarized) {
        // Reporting and status are ONE effect: a discarded pass must not put its reason on the new screen.
        this.#forCurrentRun(token, () => {
          if (result.error) {
            const message =
              result.error instanceof Error ? result.error.message : String(result.error);
            // RAW message only — the localized fallback lives in `StoppedScreen`.
            this.#host.onProblem(
              problemOf("DIARIZATION_SKIPPED", { detail: message || undefined }),
            );
          }
          this.#publishAnnotation({ status: "skipped" });
        });
        return;
      }

      this.#setAnnotation(token, { aligned: result.aligned });

      // Best-effort: must not disturb the already-complete plain .txt/.srt.
      const sink = this.#host.sink();
      const base = this.#host.baseName();
      if (sink && base) {
        try {
          // The resolver reads `#speakerNames`, the SAME source `renameSpeaker()` rewrites through, so a rename landing before this write is never lost (SD-2);
          // unreachable from the UI today (`SpeakerView` mounts only once `aligned` is set).
          await this.#forCurrentRun(token, () =>
            writeSpeakerTranscripts(sink, base, result.aligned, {
              speakerName: this.#speakerNameResolver,
            }),
          );
        } catch (error) {
          if (error instanceof StaleRunError) throw error;
          this.#host.onProblem(problemOf("TRANSCRIPT_WRITE_FAILED"));
        }
      }

      // Re-checked after the write's await: a session begun during it must not show this step as finished.
      this.#setAnnotation(token, { status: "done" });
    } catch (error) {
      this.#discardIfSuperseded(error);
    }
  }

  /** The consumer rides along on an import's transcription pass (one read of the file) and loads the models itself, not via the fire-and-forget prefetch. */
  beginAnnotation(autoAnnotate: boolean, token: RunToken): RangeDiarizationConsumer | undefined {
    if (!autoAnnotate) return undefined;
    const diarizer = this.#host.diarizer();
    this.#setAnnotation(token, { status: "running" });
    this.#host.clearProblem("DIARIZATION_SKIPPED");
    return createRangeDiarizationConsumer(diarizer, {
      finishOptions: resolveFinishOptions({}),
      prepare: () => diarizer.initialize(),
    });
  }

  /** A throw here must still reach the caller's catch (the controller's import run). */
  settleAnnotation(audio: Blob, pass: PostHocRunResult | null, token: RunToken): void {
    try {
      // Reachable only through `#forCurrentRun`, so no `await` can sit between the check and the write.
      // Staleness BEFORE parking, or a superseded pass's audio lands under the new session's `canRun`.
      this.#setAnnotation(token, { canRun: true });
      this.#pendingAnnotation = audio;
      if (pass === null) return;
      this.#forCurrentRun(token, () => this.#host.reportGaps(pass));
      const segments = this.#host.transcript();
      if (pass.diarizationError) {
        // Routed to `'skipped'` rather than hanging on `'running'`.
        void this.#applyAnnotation(diarizationFallback(segments, pass.diarizationError), token);
        return;
      }
      if (!pass.timeline) return;
      void this.#applyAnnotation(
        segments.length === 0
          ? diarizationFallback(segments)
          : diarizationResult(segments, pass.timeline),
        token,
      );
    } catch (error) {
      this.#discardIfSuperseded(error);
    }
  }
}
