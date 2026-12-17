/** The speaker stage of a Recording Session — annotation state, run-token guard, SD-2 rename rewrite; driven by `SessionController`, the facade. */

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

/** The post-hoc speaker stage of one run. `aligned` is non-null only once a pass succeeded; `'skipped'` is the graceful outcome, reported via `DIARIZATION_SKIPPED`. */
export interface AnnotationState {
  readonly status: "idle" | "running" | "done" | "skipped";
  readonly aligned: AlignedSegment[] | null;
  /** Whether the on-demand "Sprecher erkennen" ("identify speakers") action has audio to work on — the recorded blob itself stays private. */
  readonly canRun: boolean;
  /** The count the user stated, which removes the hardest unsupervised decision from the pipeline. `null` = automatic. */
  readonly speakerCount: number | null;
  /** Completed-of-N ranges while a pass walks the recording, `null` when nothing is running. */
  readonly ranges: { readonly done: number; readonly total: number } | null;
}

/** Identifies ONE run of this session; opaque, only ever compared for equality. Modelled on, but not shared with, the diarization worker's own run-token gate — a different failure one layer down. */
export type RunToken = string;

/** Thrown when a speaker pass tries to touch a session that has already been replaced — a discard, caught at the two boundaries where a pass's effects land. */
class StaleRunError extends Error {
  constructor(token: RunToken, current: RunToken) {
    super(
      `the speaker pass of ${token} tried to touch the session, which is on ${current} — ` +
        "a newer recording or import has replaced it. The stale pass is discarded rather than applied.",
    );
    this.name = "StaleRunError";
  }
}

/** A fresh session's speaker stage — the single definition of that reset, reached through `begin()` below and the controller's initial snapshot. */
export const INITIAL_ANNOTATION: AnnotationState = {
  status: "idle",
  aligned: null,
  canRun: false,
  speakerCount: null,
  ranges: null,
};

/** What the speaker stage needs from the controller: the run it belongs to, where its state is published, and the collaborators it drives. */
interface SpeakerStageHost {
  runToken(): RunToken;
  annotation(): AnnotationState;
  publish(annotation: AnnotationState): void;
  sink(): FileSink | null;
  /** The transcript currently on screen, as the aligner wants it. Empty when nothing was transcribed. */
  transcript(): TimedTextSegment[];
  diarizer(): Diarizer;
  onProblem(problem: Problem): void;
  reportGaps(pass: PostHocRunResult): void;
  clearProblem(code: ProblemCode): void;
  runPass(blob: Blob, deps: PostHocRunDeps): Promise<PostHocRunResult>;
  openSource(
    blob: Blob,
    hooks: { onScanProgress: (fraction: number) => void },
  ): Promise<PcmRangeSource>;
}

export class SpeakerStage {
  readonly #host: SpeakerStageHost;
  /** The recorded audio a finished run parks for the on-demand "Sprecher erkennen" ("identify speakers") button — not run automatically once the audience has left. */
  #pendingAnnotation: Blob | null = null;

  /**
   * SD-2: renames the UI has collected for the current run's speakers,
   * keyed by 0-based speaker index. A swappable `SpeakerNameResolver`
   * (`#speakerNameResolver`) reads through this, so both the FIRST write in
   * `#applyAnnotation` and a later `renameSpeaker()` rewrite resolve names
   * identically. Reset per run in `begin()` — a rename never survives
   * into a new Recording's speakers, which don't share indices with the old
   * ones.
   */
  #speakerNames = new Map<number, string>();

  constructor(host: SpeakerStageHost) {
    this.#host = host;
  }

  /** The speaker half of beginning a run: nothing parked, no renames, no stale skip notice, an empty stage. */
  begin(): void {
    this.#pendingAnnotation = null;
    this.#speakerNames = new Map();
    this.#host.clearProblem("DIARIZATION_SKIPPED");
    this.#publishAnnotation(INITIAL_ANNOTATION);
  }

  /** Puts the speaker stage back to untouched WITHOUT beginning a new run — for an import whose pass failed, where the session goes on existing and only its speaker half is over. */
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

  /**
   * The generation check, and there is exactly one of it: every side effect
   * of a speaker pass is reachable only through here, holding the token it
   * was started with, and a superseded token throws. `effect` runs
   * synchronously, so nothing can move between the check and the write it
   * guards.
   */
  #forCurrentRun<T>(token: RunToken, effect: () => T): T {
    if (token !== this.#host.runToken()) throw new StaleRunError(token, this.#host.runToken());
    return effect();
  }

  /** The unguarded publish — the caller is responsible for staleness (most call sites go through `#forCurrentRun`). */
  #publishAnnotation(patch: Partial<AnnotationState>): void {
    this.#host.publish({ ...this.#host.annotation(), ...patch });
  }

  /** The ordinary case: one guarded state change belonging to `token`'s pass. */
  #setAnnotation(token: RunToken, patch: Partial<AnnotationState>): void {
    this.#forCurrentRun(token, () => this.#publishAnnotation(patch));
  }

  /** The discard boundary: a pass whose session was replaced is absorbed here, silently; anything else keeps travelling, because a real failure is still a failure. */
  #discardIfSuperseded(error: unknown): void {
    if (!(error instanceof StaleRunError)) throw error;
  }

  /** A progress touch from inside a running pass. Its `StaleRunError` is absorbed right here, not thrown outward: this runs inside `postHocRun`'s range loop, which would otherwise count it as a failed range. */
  #reportAnnotationRanges(token: RunToken, ranges: AnnotationState["ranges"]): void {
    try {
      this.#setAnnotation(token, { ranges });
    } catch (error) {
      this.#discardIfSuperseded(error);
    }
  }

  /**
   * The "recognise the speakers" intent: runs diarization on the audio a
   * finished run parked (also the retry/re-run). The refusal is spoken, not
   * silent: a second pass is refused with `ANNOTATION_BUSY` because one ORT
   * session cannot serve two. `begin()` resets `annotation.status`
   * per session, so a replaced session no longer blocks a new pass — the
   * run token, not this flag, decides whose writes land.
   */
  async annotate(): Promise<void> {
    if (this.#host.annotation().status === "running") {
      this.#host.onProblem(problemOf("ANNOTATION_BUSY"));
      return;
    }
    const audio = this.#pendingAnnotation;
    if (audio === null) return; // nothing parked — the control is not offered either
    await this.#runAnnotation(audio, this.#host.annotation().speakerCount);
  }

  /**
   * The user usually knows how many people spoke, and saying so removes the
   * hardest unsupervised decision — the count — from the pipeline. Per
   * session; a new run resets it with the rest of the speaker stage.
   */
  setSpeakerCount(count: number | null): void {
    // No token guard: a synchronous UI intent, not a step of a long-running pass.
    this.#publishAnnotation({ speakerCount: count });
  }

  /**
   * Resolves a 0-based speaker index through `#speakerNames`; `undefined`
   * for an un-renamed speaker defers to `speakerTranscript.ts`'s own
   * "Sprecher N" ("speaker N") default — `src/session/` is checked to import no UI copy
   * (`trust/i18nBoundary.ts`), so the generic label is deliberately left to
   * the output layer rather than computed here.
   */
  #speakerNameResolver = (speaker: number): string | undefined => this.#speakerNames.get(speaker);

  /**
   * SD-2: a rename made in `SpeakerView` must reach the exported
   * `-sprecher.txt`/`.srt` too, not just the on-screen turns — those files
   * were already written (post-hoc, once) by the time a rename can happen,
   * so honoring the promise means REWRITING them in place.
   * `writeSpeakerTranscripts` always opens `{ truncate: true }`, so this
   * replaces the earlier content rather than doubling it up.
   *
   * Fire-and-forget from the UI's perspective, like `setSpeakerCount` — the
   * name change shows on screen immediately regardless of how the export
   * rewrite turns out. Guarded by the run token the same way the first
   * write is: a rename that arrives for a run already superseded by a new
   * recording/import is silently discarded rather than landing on the new
   * run's files (see `#discardIfSuperseded`).
   */
  renameSpeaker(speaker: number, name: string): void {
    this.#speakerNames.set(speaker, name);
    // Single-flight, latest-wins: SpeakerView calls this once per keystroke,
    // and overlapping truncating rewrites of the same two files would let an
    // OLDER write commit last (an SD-2 break the screen never shows). One
    // rewrite runs at a time; renames arriving meanwhile coalesce into one
    // follow-up that reads the newest names from the map.
    this.#speakerRewriteToken = this.#host.runToken();
    if (this.#speakerRewriteInFlight) {
      this.#speakerRewriteQueued = true;
      return;
    }
    this.#speakerRewriteInFlight = true;
    void (async () => {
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

  #speakerRewriteInFlight = false;
  #speakerRewriteQueued = false;
  #speakerRewriteToken: RunToken = "";

  async #rewriteSpeakerTranscripts(token: RunToken): Promise<void> {
    try {
      // Nothing to rewrite before the pass has produced a timeline — SpeakerView
      // itself only mounts once `aligned` is set, so this guards the controller's
      // own contract rather than a reachable UI state.
      const aligned = this.#forCurrentRun(token, () => this.#host.annotation().aligned);
      if (!aligned) return;
      const sink = this.#host.sink();
      if (!sink) return;
      await this.#forCurrentRun(token, () =>
        writeSpeakerTranscripts(sink, aligned, { speakerName: this.#speakerNameResolver }),
      );
      // Re-checked after the write's own await window: a run that began during it
      // must not have this stale rewrite treated as belonging to it.
      this.#assertCurrentRun(token);
    } catch (error) {
      if (error instanceof StaleRunError) {
        this.#discardIfSuperseded(error);
        return;
      }
      this.#host.onProblem(problemOf("TRANSCRIPT_WRITE_FAILED"));
    }
  }

  /** Throws `StaleRunError` if `token` is no longer the current run; otherwise a no-op. */
  #assertCurrentRun(token: RunToken): void {
    this.#forCurrentRun(token, () => {});
  }

  /**
   * The meeting/live path's second pass: nothing was diarized during the
   * recording, so the file is read again — the same ranged loop, the same
   * memory bound — with only the speaker consumer attached.
   */
  async #runAnnotation(audio: Blob, knownSpeakerCount: number | null): Promise<void> {
    const token = this.#host.runToken(); // binds this pass to the session that asked for it
    const segments = this.#host.transcript();
    if (segments.length === 0) {
      this.#setAnnotation(token, { status: "skipped" }); // nothing transcribed → nothing to annotate
      return;
    }

    this.#setAnnotation(token, { status: "running", ranges: null });
    this.#host.clearProblem("DIARIZATION_SKIPPED");
    const diarizer = this.#host.diarizer();
    const result = await runDiarization(
      { segments, knownSpeakerCount: knownSpeakerCount ?? undefined },
      {
        initialize: (onProgress) => diarizer.initialize(onProgress),
        runPass: async (finishOptions) => {
          const pass = await this.#host.runPass(audio, {
            openSource: (source, hooks) => this.#host.openSource(source, hooks),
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
          // Guarded: a superseded token's gap counts must not land on the new session's screen.
          this.#forCurrentRun(token, () => this.#host.reportGaps(pass)); // a speakers-only pass still owes the same gap reporting
          // The pass carries its own speaker failure instead of rejecting; rethrown so `runDiarization`'s catch builds the fallback.
          if (pass.diarizationError) throw pass.diarizationError;
          return pass.timeline ?? [];
        },
      },
    );

    await this.#applyAnnotation(result, token);
  }

  /** The half of a speaker pass once a timeline exists: show it, write `-sprecher.*`, mark done. Every effect goes through `#forCurrentRun`; a superseded token lands in the `catch` and is dropped. */
  async #applyAnnotation(result: DiarizationRunResult, token: RunToken): Promise<void> {
    try {
      if (!result.diarized) {
        // Keep the plain transcript as-is; if it was an actual failure, surface the reason so a skip is diagnosable.
        // Reporting and the status are ONE effect: a discarded pass must not put its reason on the new screen.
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

      // Write the speaker-labeled export; best-effort, must not disturb the already-complete plain .txt/.srt.
      const sink = this.#host.sink();
      if (sink) {
        try {
          // Reachable only through `#forCurrentRun`, so no `await` can be inserted between the check and the write.
          // Resolver reads `#speakerNames` — the SAME source `renameSpeaker()`
          // rewrites through — so a rename that lands before this first write
          // finishes is never lost (SD-2), even though no UI can trigger that
          // today (`SpeakerView` only mounts once `aligned` is already set).
          await this.#forCurrentRun(token, () =>
            writeSpeakerTranscripts(sink, result.aligned, {
              speakerName: this.#speakerNameResolver,
            }),
          );
        } catch (error) {
          if (error instanceof StaleRunError) throw error;
          this.#host.onProblem(problemOf("TRANSCRIPT_WRITE_FAILED"));
        }
      }

      // Re-checked after the write's own `await` window, so a session that
      // began during it doesn't show the previous run's speaker step as finished.
      this.#setAnnotation(token, { status: "done" });
    } catch (error) {
      this.#discardIfSuperseded(error);
    }
  }

  /**
   * Builds the speaker consumer that rides along on an import's
   * transcription pass — one read of the file, not two. Loads the models
   * itself here, rather than relying on the fire-and-forget prefetch.
   */
  beginAnnotation(autoAnnotate: boolean, token: RunToken): RangeDiarizationConsumer | undefined {
    if (!autoAnnotate) return undefined;
    const diarizer = this.#host.diarizer();
    this.#setAnnotation(token, { status: "running" });
    this.#host.clearProblem("DIARIZATION_SKIPPED");
    return createRangeDiarizationConsumer(diarizer, {
      finishOptions: resolveFinishOptions({}),
      prepare: () => diarizer.initialize(() => {}),
    });
  }

  /** Parks the finished run's audio for the on-demand button, and, when there WAS a pass, applies its speaker half. A throw here must still reach the caller's catch (the controller's import run). */
  settleAnnotation(audio: Blob, pass: PostHocRunResult | null, token: RunToken): void {
    try {
      // Staleness must be checked BEFORE anything is parked, or a superseded pass's audio
      // lands under the new session's `canRun` flag.
      this.#setAnnotation(token, { canRun: true });
      this.#pendingAnnotation = audio;
      // `pass` is `null` after a live stop — park the audio and stop there.
      if (pass === null) return;
      this.#forCurrentRun(token, () => this.#host.reportGaps(pass));
      const segments = this.#host.transcript();
      if (pass.diarizationError) {
        // The speaker half failed, the transcript stays — routed to `'skipped'` rather than hanging on `'running'`.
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
