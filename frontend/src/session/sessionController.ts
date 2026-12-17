/**
 * `SessionController` — the aggregate root of a Recording Session
 * (`CONTEXT.md`), its capture half (drives `RecordingCoordinator` and
 * `LiveCapture`, serializes start/stop/import/annotate). A speaker pass
 * carries a `RunToken` at each step so a step from a superseded run is
 * rejected rather than counted into the current one. Only a `Problem` and a
 * `SessionSnapshot` cross out to the UI; nothing is ever written back in.
 */

import { openProductionRangeSource } from "../audio/fileRangeReader";
import { LiveCapture, type LiveCaptureStartOptions } from "../audio/liveCapture";
import type { PcmRangeSource } from "../audio/pcmRangeSource";
import { startOpusRecorder } from "../audio/recorder";
import { captureSystemAudio, SystemAudioError } from "../audio/systemAudio";
import type { AlignedSegment, TimedTextSegment } from "../diarization/align";
import { AudioDecodeError } from "../diarization/audioDecode";
import type { Diarizer } from "../engine/engine";
import type { FallbackSink, FileSink, FileSystemAccessSink } from "../output/fileSink";
import { createFileSink } from "../output/fileSink";
import { writeSpeakerTranscripts } from "../output/writeSpeakerTranscripts";
import type { WakeLockController } from "../runtime/wakeLock";
import type { SessionStore } from "../storage/sessionStore";
// Type-only: the language is only passed through to `Engine`, so no UI value
// or bundle-graph dependency crosses here.
import type { TranscriptionLanguage } from "../ui/LanguageSelect";
import type { TranscriptSegment } from "../worker/model/transcriptionEngine";
import type { TranscriptMessage } from "../worker/transcription.worker";
import {
  type DiarizationRunResult,
  diarizationFallback,
  diarizationResult,
  resolveFinishOptions,
  runDiarization,
} from "./diarizationRun";
import type { ImportPhase } from "./importPipeline";
import {
  type PostHocRunDeps,
  type PostHocRunResult,
  postHocRun,
  type RangeDiarizationConsumer,
} from "./postHocRun";
import { type Problem, type ProblemCode, problemOf } from "./problem";
import { createRangeDiarizationConsumer } from "./rangeDiarizationConsumer";
import {
  type FinalSegment,
  type RecorderHandle,
  type RecorderStarter,
  RecordingCoordinator,
  type RecordingCoordinatorDeps,
} from "./recordingCoordinator";

/** Says a pass's coverage gaps out loud once, at the end. Shared by both post-hoc passes; a failed range is reported last, winning the one-message channel. */
export function reportPassGaps(
  pass: Pick<PostHocRunResult, "emptyRanges" | "failedRanges" | "rangeCount">,
  report: (p: Problem) => void,
): void {
  if (pass.emptyRanges > 0) {
    report(
      problemOf("RANGE_EMPTY", { context: { count: pass.emptyRanges, total: pass.rangeCount } }),
    );
  }
  if (pass.failedRanges > 0) {
    report(
      problemOf("RANGE_FAILED", { context: { count: pass.failedRanges, total: pass.rangeCount } }),
    );
  }
}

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

/** The controller's public state — deliberately narrow: `mode` lives elsewhere (owned by `App`). */
export interface SessionSnapshot {
  readonly busy: boolean;
  /** Where the run is. `'finished'` covers both a stopped recording and a finished import; `'failed'` is only an unreadable import. */
  readonly phase: "idle" | "recording" | "processing" | "finished" | "failed";
  /** True while `stop()` is still draining/closing the writers. */
  readonly finalizing: boolean;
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

/** What a `start()` attempt did. `'start-failed'` is a named override: in meeting mode `'capture-failed'` already means system-audio capture failed. */
export type StartOutcome =
  | "started"
  | "rejected"
  | "mic-denied"
  | "start-failed"
  | "no-system-audio"
  | "cancelled"
  | "capture-failed";

/** The slice of `Engine` this controller needs — a structural fake in tests, the real `Engine` in production. */
export interface EngineLike {
  onSegment(cb: (message: TranscriptMessage) => void): () => void;
  /** A bound field on the real `Engine`, so it can be handed straight to `LiveCapture`'s `onPcm`. */
  feedAudio: (pcm: Float32Array) => void;
  startLive(language?: string): void;
  stopLive(): Promise<void>;
  transcribeFile(
    pcm: Float32Array,
    onProgress?: (fraction: number) => void,
    language?: string,
  ): Promise<TranscriptSegment[]>;
  /** The lazy diarization handle (the worker is created on the first call) — the speaker half of a run. */
  diarizer(): Diarizer;
}

/** The slice of `TranscriptStore` this controller needs. */
export interface TranscriptStoreLike {
  /** `TranscriptStore` returns the stored segment; the controller ignores it. */
  append(segment: FinalSegment): unknown;
  /** A fresh transcript for a new run — every entry point resets before its first `await`. */
  reset(): void;
  /** The transcript currently on screen — what the speaker pass aligns against. Bounded (R14): past `DISPLAY_CAP` the oldest rows are gone, so the speaker export inherits that window. */
  getSnapshot(): { readonly segments: readonly TimedTextSegment[] } | null;
}

/** The slice of `RecordingCoordinator` this controller needs. */
export interface CoordinatorLike {
  readonly sink: FileSink | null;
  readonly outputName: string | null;
  start(startRecorder: RecorderStarter): Promise<void>;
  stop(): Promise<void>;
  readRecordedAudio(): Promise<Blob | null>;
  handleFinal(segment: FinalSegment): Promise<void>;
}

/** The slice of `LiveCapture` this controller needs. */
export interface CaptureLike {
  readonly recordStream: MediaStream | null;
  getLevel: () => number;
  start(options: LiveCaptureStartOptions): Promise<void>;
  stop(): void;
}

export interface SessionControllerDeps {
  // Composition root: App owns these; engine readiness is App's own concern, not the session's.
  engine: EngineLike;
  transcriptStore: TranscriptStoreLike;
  sessionStore: SessionStore;
  wakeLock: WakeLockController | null;
  /** App's problem channel — everything the controller owns reports through this. */
  onProblem: (problem: Problem) => void;
  /** Withdraws every problem carrying `code`. Used once: `DIARIZATION_SKIPPED` belongs to ONE speaker pass, so a fresh session must clear a stale notice rather than leave it standing. */
  clearProblem: (code: ProblemCode) => void;
  // Optional module defaults, lazy arrows: they read the imported binding
  // at CALL time, so `vi.mock` in App.test.tsx still takes effect.
  createCoordinator?: (deps: RecordingCoordinatorDeps) => CoordinatorLike;
  createCapture?: () => CaptureLike;
  createSink?: () => Promise<FileSink>;
  getUserMedia?: () => Promise<MediaStream>;
  captureSystemAudio?: () => Promise<MediaStream>;
  startRecorder?: (
    stream: MediaStream,
    options: { onChunk: (chunk: Blob) => void },
  ) => RecorderHandle | null;
  runPass?: (blob: Blob, deps: PostHocRunDeps) => Promise<PostHocRunResult>;
  openSource?: (
    blob: Blob,
    hooks: { onScanProgress: (fraction: number) => void },
  ) => Promise<PcmRangeSource>;
}

type Listener = () => void;

/** A fresh session's speaker stage — the single definition of that reset, reached only through `#beginSession()` below. */
const INITIAL_ANNOTATION: AnnotationState = {
  status: "idle",
  aligned: null,
  canRun: false,
  speakerCount: null,
  ranges: null,
};

const INITIAL_SNAPSHOT: SessionSnapshot = {
  busy: false,
  phase: "idle",
  finalizing: false,
  processing: { phase: "decoding" },
  output: { chosen: false, name: null, isFallback: false },
  annotation: INITIAL_ANNOTATION,
};

export class SessionController {
  readonly #deps: SessionControllerDeps;
  readonly #coordinator: CoordinatorLike;
  readonly #capture: CaptureLike;

  readonly #listeners = new Set<Listener>();
  #snapshot: SessionSnapshot = INITIAL_SNAPSHOT;
  #transitioning = false;
  /** The output folder chosen via `chooseOutputTarget()` this session — reused so a recording start doesn't re-prompt the picker when a choice already exists. */
  #outputSink: FileSink | null = null;
  /** Which shape the current run is, captured at `start()`. Private: `stop()` is its only reader, to choose the live drain vs. the meeting's post-hoc pass. */
  #mode: "record" | "meeting" = "record";
  /** The transcription language for this run, captured at `start()` and at `importAudio()`. `undefined` only before either has ever run. */
  #language: TranscriptionLanguage | undefined;
  /** The token of the run that is current right now. Every entry point mints a new one in `#beginSession()`, invalidating every earlier one. */
  #runToken: RunToken = "run-0";
  #runSequence = 0;
  /** The recorded audio a finished run parks for the on-demand "Sprecher erkennen" ("identify speakers") button — not run automatically once the audience has left. */
  #pendingAnnotation: Blob | null = null;
  /**
   * SD-2: renames the UI has collected for the current run's speakers,
   * keyed by 0-based speaker index. A swappable `SpeakerNameResolver`
   * (`#speakerNameResolver`) reads through this, so both the FIRST write in
   * `#applyAnnotation` and a later `renameSpeaker()` rewrite resolve names
   * identically. Reset per run in `#beginSession` — a rename never survives
   * into a new Recording's speakers, which don't share indices with the old
   * ones.
   */
  #speakerNames = new Map<number, string>();

  constructor(deps: SessionControllerDeps) {
    this.#deps = deps;

    this.#coordinator = (deps.createCoordinator ?? ((d) => new RecordingCoordinator(d)))({
      createSink: async () => this.#outputSink ?? this.#createAndRecordSink(),
      sessionStore: deps.sessionStore,
      wakeLock: deps.wakeLock,
      // A recording that is no longer being written says so while it happens.
      onPersistenceFailure: ({ what, error }) => {
        // eslint-disable-next-line no-console
        console.error(`[persist] ${what} write failed:`, error);
        // Degraded severity keeps this from being pushed off the line by a
        // lesser problem. No `detail`: persistence errors may carry
        // filesystem paths, and the report is built for public pasting.
        deps.onProblem(
          problemOf(what === "audio" ? "AUDIO_WRITE_FAILED" : "TRANSCRIPT_WRITE_FAILED"),
        );
      },
    });
    this.#capture = (deps.createCapture ?? (() => new LiveCapture()))();
  }

  /** `useSyncExternalStore`'s `subscribe` — same shape as `TranscriptStore`/`Engine`. */
  subscribe = (listener: Listener): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  /** `useSyncExternalStore`'s `getSnapshot` — same object reference until the next change, a new one after. */
  getSnapshot = (): SessionSnapshot => this.#snapshot;

  /** Stable bound field, like `LiveCapture#getLevel` — `<VuMeter getLevel={controller.getLevel} />` never needs a fresh closure per render. */
  getLevel = (): number => this.#capture.getLevel();

  #publish(patch: Partial<SessionSnapshot>): void {
    this.#snapshot = { ...this.#snapshot, ...patch };
    for (const listener of this.#listeners) listener();
  }

  /** Begins a run: a new token, an empty speaker stage, no stale skip notice — synchronous, so a pass of the previous session is stale from the first instant of the new one. */
  #beginSession(): RunToken {
    this.#runSequence += 1;
    this.#runToken = `run-${this.#runSequence}`;
    this.#pendingAnnotation = null;
    this.#speakerNames = new Map();
    this.#deps.clearProblem("DIARIZATION_SKIPPED");
    this.#publishAnnotation(INITIAL_ANNOTATION);
    return this.#runToken;
  }

  /** Puts the speaker stage back to untouched WITHOUT beginning a new run — for an import whose pass failed, where the session goes on existing and only its speaker half is over. */
  #clearAnnotation(token: RunToken): void {
    try {
      this.#forCurrentRun(token, () => {
        this.#pendingAnnotation = null;
        this.#deps.clearProblem("DIARIZATION_SKIPPED");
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
    if (token !== this.#runToken) throw new StaleRunError(token, this.#runToken);
    return effect();
  }

  /** The unguarded publish — the caller is responsible for staleness (most call sites go through `#forCurrentRun`). */
  #publishAnnotation(patch: Partial<AnnotationState>): void {
    this.#publish({ annotation: { ...this.#snapshot.annotation, ...patch } });
  }

  /** The ordinary case: one guarded state change belonging to `token`'s pass. */
  #setAnnotation(token: RunToken, patch: Partial<AnnotationState>): void {
    this.#forCurrentRun(token, () => this.#publishAnnotation(patch));
  }

  /** The discard boundary: a pass whose session was replaced is absorbed and logged here; anything else keeps travelling, because a real failure is still a failure. */
  #discardIfSuperseded(error: unknown): void {
    if (!(error instanceof StaleRunError)) throw error;
    // eslint-disable-next-line no-console
    console.warn("[session]", (error as Error).message);
  }

  /** A progress touch from inside a running pass. Its `StaleRunError` is absorbed right here, not thrown outward: this runs inside `postHocRun`'s range loop, which would otherwise count it as a failed range. */
  #reportAnnotationRanges(token: RunToken, ranges: AnnotationState["ranges"]): void {
    try {
      this.#setAnnotation(token, { ranges });
    } catch (error) {
      this.#discardIfSuperseded(error);
    }
  }

  /** The transcript currently on screen, as the aligner wants it. Empty when nothing was transcribed. */
  #currentTranscript(): TimedTextSegment[] {
    return (this.#deps.transcriptStore.getSnapshot()?.segments ?? []).map((s) => ({
      text: s.text,
      startMs: s.startMs,
      endMs: s.endMs,
    }));
  }

  /**
   * Wires Engine's raw `final` segment stream to the live display and to
   * persistence/export. Deliberately no `engine.dispose()` in the cleanup:
   * `App` owns Engine as a render-time singleton, and `attach()`'s cleanup
   * runs on every `<StrictMode>` remount in dev — disposing there would
   * terminate the worker while the remount kept the same, now-dead Engine,
   * hanging the next start at 0%.
   */
  attach(): () => void {
    const unsubscribe = this.#deps.engine.onSegment((message) => {
      const segment = { text: message.text, startMs: message.startMs, endMs: message.endMs };
      this.#deps.transcriptStore.append(segment); // live display
      // Mirror into persistence/export; fire-and-forget, failures reported via `onPersistenceFailure`.
      void this.#coordinator.handleFinal(segment).catch(() => {});
    });

    return () => {
      this.#capture.stop();
      unsubscribe();
    };
  }

  // Synchronous re-entrancy guard: without it a double-tap could fire two concurrent
  // starts or race a stop against a restart, since `deviceState` only flips after the
  // async work resolves. Not the whole guard: `start()` also holds a phase precondition,
  // because `App`'s derived `deviceState` catches up one commit after `busy` clears.
  async #runExclusive<T>(fn: () => Promise<T>, whenBusy: T): Promise<T> {
    if (this.#transitioning) return whenBusy;
    this.#transitioning = true;
    this.#publish({ busy: true });
    try {
      return await fn();
    } finally {
      this.#transitioning = false;
      this.#publish({ busy: false });
    }
  }

  /** The "choose a folder" intent. Runs outside the guard section, deliberately: holding a re-entrancy guard across a file picker (unbounded user deliberation) is the build shape this pass exists to remove. */
  async chooseOutputTarget(): Promise<{ chosen: boolean }> {
    let sink: FileSink;
    try {
      sink = await this.#createSink();
    } catch {
      return { chosen: false }; // picker cancelled → snapshot stays untouched
    }
    this.#outputSink = sink;
    this.#recordOutput(sink);
    return { chosen: true };
  }

  /** Adopts the output target from the sink the COORDINATOR actually retains, not the one this controller may have created up front — once a session has started, the coordinator's sink is authoritative. */
  #adoptCoordinatorOutput(): void {
    this.#publish({
      output: {
        chosen: true,
        name: this.#coordinator.outputName,
        isFallback: this.#coordinator.sink?.kind === "fallback",
      },
    });
  }

  /** The microphone permission probe, run right after the folder picker closes. The stream is released immediately — only the permission mattered. Touches the output target not at all. */
  async probeMicrophone(): Promise<"granted" | "denied"> {
    try {
      const mic = await this.#getUserMedia();
      for (const track of mic.getTracks()) track.stop();
      return "granted";
    } catch {
      return "denied";
    }
  }

  #createSink(): Promise<FileSink> {
    return (this.#deps.createSink ?? (() => createFileSink()))();
  }

  #getUserMedia(): Promise<MediaStream> {
    return (
      this.#deps.getUserMedia ?? (() => navigator.mediaDevices.getUserMedia({ audio: true }))
    )();
  }

  #captureSystemAudio(): Promise<MediaStream> {
    return (this.#deps.captureSystemAudio ?? (() => captureSystemAudio()))();
  }

  #runPass(blob: Blob, deps: PostHocRunDeps): Promise<PostHocRunResult> {
    return (this.#deps.runPass ?? ((b, d) => postHocRun(b, d)))(blob, deps);
  }

  #openSource(
    blob: Blob,
    hooks: { onScanProgress: (fraction: number) => void },
  ): Promise<PcmRangeSource> {
    return (this.#deps.openSource ?? ((b, h) => openProductionRangeSource(b, h)))(blob, hooks);
  }

  /** The parallel `.webm` recorder over the capture's mixed stream. Chunks go to the coordinator's `.webm` writer; the post-hoc pass reads that file back. */
  #recorderStarter(): RecorderStarter {
    return (onChunk) => {
      try {
        return (
          this.#deps.startRecorder ?? ((stream, options) => startOpusRecorder(stream, options))
        )(this.#capture.recordStream!, { onChunk });
      } catch {
        return null; // no MediaRecorder → transcript-only recording, still valid
      }
    };
  }

  /** The "a sink was created here" path — `RecordingCoordinator`'s `createSink` dep falls through to this when no sink was chosen up front. Deliberately does not assign `#outputSink`. */
  async #createAndRecordSink(): Promise<FileSink> {
    const sink = await this.#createSink();
    this.#recordOutput(sink);
    return sink;
  }

  /** Fallback-ness is recorded here, at sink creation, not guessed later — the sink itself is the only source of truth for how it degraded. */
  #recordOutput(sink: FileSink): void {
    this.#publish({
      output: { chosen: true, name: sink.name ?? null, isFallback: sink.kind === "fallback" },
    });
  }

  // The end-of-session download affordance for a session whose sink never
  // had real folder access. Reads the SAME sink instance the post-hoc
  // `-sprecher.*` files are written through, so re-collecting after
  // annotation finishes picks those up too — deliberately not cached.
  // A bound arrow field, like `getLevel`, so its identity is stable per render.
  collectDownloads = async (): Promise<Map<string, Blob>> => {
    const sink = this.#coordinator.sink;
    if (!sink) return new Map();
    if (sink.kind === "fallback") return (sink as FallbackSink).collectDownloads();
    const liveMirror = sink as FileSystemAccessSink;
    if (liveMirror.degraded) return liveMirror.collectFallbackDownloads();
    return new Map();
  };

  /**
   * The "recognise the speakers" intent: runs diarization on the audio a
   * finished run parked (also the retry/re-run). The refusal is spoken, not
   * silent: a second pass is refused with `ANNOTATION_BUSY` because one ORT
   * session cannot serve two. `#beginSession` resets `annotation.status`
   * per session, so a replaced session no longer blocks a new pass — the
   * run token, not this flag, decides whose writes land.
   */
  async annotate(): Promise<void> {
    if (this.#snapshot.annotation.status === "running") {
      this.#deps.onProblem(problemOf("ANNOTATION_BUSY"));
      return;
    }
    const audio = this.#pendingAnnotation;
    if (audio === null) return; // nothing parked — the control is not offered either
    await this.#runAnnotation(audio, this.#snapshot.annotation.speakerCount);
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
    this.#speakerRewriteToken = this.#runToken;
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
      const aligned = this.#forCurrentRun(token, () => this.#snapshot.annotation.aligned);
      if (!aligned) return;
      const sink = this.#coordinator.sink;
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
      this.#deps.onProblem(problemOf("TRANSCRIPT_WRITE_FAILED"));
    }
  }

  /** Throws `StaleRunError` if `token` is no longer the current run; otherwise a no-op. */
  #assertCurrentRun(token: RunToken): void {
    this.#forCurrentRun(token, () => {});
  }

  /** Adopts a crash-recovered transcript onto the "stopped" screen. `App` owns the recovery scan; no `#beginSession()`, which would erase the very segments being landed. */
  adoptRecoveredTranscript(segments: readonly FinalSegment[]): void {
    for (const segment of segments) {
      this.#deps.transcriptStore.append(segment);
    }
    this.#publish({ phase: "finished" });
  }

  /**
   * The meeting/live path's second pass: nothing was diarized during the
   * recording, so the file is read again — the same ranged loop, the same
   * memory bound — with only the speaker consumer attached.
   */
  async #runAnnotation(audio: Blob, knownSpeakerCount: number | null): Promise<void> {
    const token = this.#runToken; // binds this pass to the session that asked for it
    const segments = this.#currentTranscript();
    if (segments.length === 0) {
      this.#setAnnotation(token, { status: "skipped" }); // nothing transcribed → nothing to annotate
      return;
    }

    this.#setAnnotation(token, { status: "running", ranges: null });
    this.#deps.clearProblem("DIARIZATION_SKIPPED");
    const diarizer = this.#deps.engine.diarizer();
    const result = await runDiarization(
      { segments, knownSpeakerCount: knownSpeakerCount ?? undefined },
      {
        initialize: (onProgress) => diarizer.initialize(onProgress),
        runPass: async (finishOptions) => {
          const pass = await this.#runPass(audio, {
            openSource: (source, hooks) => this.#openSource(source, hooks),
            // No `prepare`: `runDiarization` already loaded the models.
            diarization: createRangeDiarizationConsumer(diarizer, {
              finishOptions,
              onRangeDone: (done) => {
                const ranges = this.#snapshot.annotation.ranges;
                this.#reportAnnotationRanges(token, ranges ? { ...ranges, done } : null);
              },
            }),
            onRangeCount: (total) => this.#reportAnnotationRanges(token, { done: 0, total }),
          });
          // Guarded: a superseded token's gap counts must not land on the new session's screen.
          this.#forCurrentRun(token, () => reportPassGaps(pass, this.#deps.onProblem)); // a speakers-only pass still owes the same gap reporting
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
            // eslint-disable-next-line no-console
            console.error("[diarization] skipped — error in runDiarization:", result.error);
            const message =
              result.error instanceof Error ? result.error.message : String(result.error);
            // RAW message only — the localized fallback lives in `StoppedScreen`.
            this.#deps.onProblem(
              problemOf("DIARIZATION_SKIPPED", { detail: message || undefined }),
            );
          }
          this.#publishAnnotation({ status: "skipped" });
        });
        return;
      }

      this.#setAnnotation(token, { aligned: result.aligned });

      // Write the speaker-labeled export; best-effort, must not disturb the already-complete plain .txt/.srt.
      const sink = this.#coordinator.sink;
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
          this.#deps.onProblem(problemOf("TRANSCRIPT_WRITE_FAILED"));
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
  #beginAnnotation(autoAnnotate: boolean, token: RunToken): RangeDiarizationConsumer | undefined {
    if (!autoAnnotate) return undefined;
    const diarizer = this.#deps.engine.diarizer();
    this.#setAnnotation(token, { status: "running" });
    this.#deps.clearProblem("DIARIZATION_SKIPPED");
    return createRangeDiarizationConsumer(diarizer, {
      finishOptions: resolveFinishOptions({}),
      prepare: () => diarizer.initialize(() => {}),
    });
  }

  /** Parks the finished run's audio for the on-demand button, and, when there WAS a pass, applies its speaker half. A throw here must still land in `#runImport`'s `.catch`. */
  #settleAnnotation(audio: Blob, pass: PostHocRunResult | null, token: RunToken): void {
    try {
      // Staleness must be checked BEFORE anything is parked, or a superseded pass's audio
      // lands under the new session's `canRun` flag.
      this.#setAnnotation(token, { canRun: true });
      this.#pendingAnnotation = audio;
      // `pass` is `null` after a live stop — park the audio and stop there.
      if (pass === null) return;
      this.#forCurrentRun(token, () => reportPassGaps(pass, this.#deps.onProblem));
      const segments = this.#currentTranscript();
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

  /**
   * The "begin a run" intent, for both recording shapes. Every
   * non-`'started'` outcome leaves the phase at `'idle'`. The guard section
   * is synchronous and ordered: startability first, phase precondition
   * second, no collaborator touched when either refuses.
   */
  async start(options: {
    mode: "record" | "meeting";
    language: TranscriptionLanguage;
    startable: boolean;
  }): Promise<StartOutcome> {
    return this.#runExclusive(async () => {
      if (!options.startable) return "rejected";
      if (this.#snapshot.phase !== "idle" && this.#snapshot.phase !== "finished") return "rejected";

      this.#mode = options.mode;
      this.#language = options.language;
      this.#publish({ phase: "idle" }); // before anything can fail, so a failed exit never leaves a stale 'finished'

      this.#deps.transcriptStore.reset(); // fresh transcript + run token, invalidating an in-flight prior-session pass
      this.#beginSession();

      return options.mode === "meeting" ? this.#startMeeting() : this.#startRecord();
    }, "rejected");
  }

  /** Local Recording: mic only, live-transcribed. Ordered so a cancelled folder picker aborts cleanly, which is why `engine.startLive()` is the LAST step. */
  async #startRecord(): Promise<StartOutcome> {
    // LiveCapture owns `mic` (the whole capture graph) once `start()` is
    // called — a failed `start()` tears it back down itself.
    const liveCapture = this.#capture;
    let mic: MediaStream;
    try {
      mic = await this.#getUserMedia();
    } catch {
      return "mic-denied"; // `App` shows `MicDeniedScreen`; nothing acquired, nothing reported — the screen IS the message
    }
    try {
      // A dead mic during a plain recording is reported the same way as during a meeting: the recording keeps running.
      await liveCapture.start({
        mic,
        onPcm: this.#deps.engine.feedAudio,
        onMicSilence: () => this.#deps.onProblem(problemOf("MIC_SILENT")),
      });
    } catch {
      // `liveCapture.start` already tore the mic + graph down itself. No `detail`: may carry filesystem/permission text.
      this.#deps.onProblem(problemOf("RECORD_START_FAILED"));
      liveCapture.stop();
      return "start-failed";
    }

    // Open output/persistence/wake-lock + the parallel audio recorder.
    try {
      await this.#coordinator.start(this.#recorderStarter());
    } catch {
      // Every disk/permission failure lands here identically. LiveCapture owns the teardown now.
      this.#deps.onProblem(problemOf("RECORD_START_FAILED"));
      liveCapture.stop();
      return "start-failed";
    }

    this.#adoptCoordinatorOutput(); // the sink the coordinator retained is authoritative from here on

    this.#deps.engine.startLive(this.#language);
    this.#publish({ phase: "recording" });
    return "started";
  }

  /**
   * The "Online Meeting" path, deliberately record-only: mic + system audio
   * mixed to `.webm`, no live transcription (keeps the GPU free for the
   * meeting app). `stop()` later hands the recording to `#runImport` for
   * post-hoc transcription + diarization. Output folder must already be
   * chosen: `getDisplayMedia`'s picker needs the click's gesture.
   */
  async #startMeeting(): Promise<StartOutcome> {
    // System audio first — its picker needs this click's gesture; a cancel
    // or missing checkbox aborts cleanly before touching the mic.
    let system: MediaStream;
    try {
      system = await this.#captureSystemAudio();
    } catch (error) {
      if (error instanceof SystemAudioError && error.reason === "no-audio-track")
        return "no-system-audio";
      if (error instanceof SystemAudioError && error.reason === "aborted") return "cancelled";
      return "capture-failed";
    }

    // Mic next; a denied mic tears `system` down here (LiveCapture never saw it).
    let mic: MediaStream;
    try {
      mic = await this.#getUserMedia();
    } catch {
      this.#deps.onProblem(problemOf("MEETING_START_FAILED"));
      system.getTracks().forEach((track) => {
        track.stop();
      });
      return "mic-denied";
    }

    // LiveCapture owns both streams from here on. No `onPcm`: record-only, RMS still drives the VU meter internally.
    // `onMicSilence`: the VU meter sums mic + remote, so a dead mic looks healthy while only the other side is
    // recorded; LiveCapture watches the mic branch alone and reports once, but the recording keeps running.
    const liveCapture = this.#capture;
    try {
      await liveCapture.start({
        mic,
        system,
        onMicSilence: () => this.#deps.onProblem(problemOf("MIC_SILENT")),
      });

      await this.#coordinator.start(this.#recorderStarter()); // no engine.startLive(): not transcribed live
      this.#adoptCoordinatorOutput();
      this.#publish({ phase: "recording" });
      return "started";
    } catch {
      // LiveCapture owns mic/system teardown now.
      this.#deps.onProblem(problemOf("MEETING_START_FAILED"));
      liveCapture.stop();
      return "start-failed";
    }
  }

  /** The "end this run" intent — a no-op unless a recording is actually running (see `#runExclusive`'s comment on the phase precondition). */
  async stop(): Promise<void> {
    return this.#runExclusive(async () => {
      if (this.#snapshot.phase !== "recording") return;
      const token = this.#runToken; // the run being ended — what its parked audio belongs to
      const wasMeeting = this.#mode === "meeting";
      this.#capture.stop();

      if (wasMeeting) {
        // Record-only meeting: nothing transcribed live. Close the `.webm`
        // session, then transcribe it — but not the slow diarization (the
        // audience has left; "Sprecher erkennen" ("identify speakers") runs it on demand).
        await this.#coordinator.stop();
        const audio = await this.#readRecordedAudio();
        if (audio) {
          // Not awaited: the synchronous `phase: 'processing'` inside makes a second meeting stop a no-op.
          void this.#runImport(audio, false);
        } else {
          this.#publish({ phase: "finished" }); // no recorder, or the file could not be read — nothing to process
        }
        return;
      }

      this.#publish({ phase: "finished", finalizing: true }); // "wird gespeichert …" ("saving …") until the writers are closed
      // Order matters, do NOT parallelize: `stopLive()` resolves only after the trailing segment reaches
      // `coordinator.handleFinal`; only then may the coordinator drain and close the writers.
      try {
        await this.#deps.engine.stopLive();
        await this.#coordinator.stop();
      } finally {
        this.#publish({ finalizing: false }); // files flushed + closed → "fertig, Fenster kann geschlossen werden" ("done, the window can be closed")
      }

      const audio = await this.#readRecordedAudio(); // park for the on-demand button instead of auto-running diarization
      if (audio) {
        this.#settleAnnotation(audio, null, token);
      }
    }, undefined);
  }

  /**
   * The recorded audio — read back from the `.webm` the coordinator just
   * wrote. Reads a CLOSED file, so calling before `stop()` has resolved
   * cannot silently drop the trailing chunk; it fails instead. A `.webm`
   * that cannot be read back is a stop condition, not a fallback. `null`
   * means no recorder ever ran.
   */
  async #readRecordedAudio(): Promise<Blob | null> {
    try {
      return (await this.#coordinator.readRecordedAudio()) ?? null;
    } catch (error) {
      // eslint-disable-next-line no-console
      console.error("[recording] the written .webm could not be read back:", error);
      this.#deps.onProblem(problemOf("RECORDING_UNREADABLE"));
      return null;
    }
  }

  /**
   * The "transcribe this file" intent. Auto-annotates: the user picked the
   * file and is sitting there, unlike the meeting path. Same exclusivity/
   * phase discipline as `start()`/`stop()`: refuses silently outside
   * `'idle'`/`'finished'`.
   */
  importAudio(blob: Blob, language: TranscriptionLanguage): Promise<void> {
    return this.#runExclusive(async () => {
      if (this.#snapshot.phase !== "idle" && this.#snapshot.phase !== "finished") return;
      this.#language = language;
      await this.#runImport(blob, true);
    }, undefined);
  }

  /**
   * The shared post-hoc pipeline: read the file a range at a time,
   * transcribe each range, and, for an import, segment+embed the same
   * range in the same pass. Used by both the file-import path and the
   * record-only meeting path. Never rejects: every failure ends in
   * `'failed'`; the meeting stop relies on that and does not await this.
   */
  #runImport(blob: Blob, autoAnnotate: boolean): Promise<void> {
    this.#deps.transcriptStore.reset();
    const token = this.#beginSession();
    this.#publish({ phase: "processing", processing: { phase: "decoding" } }); // synchronous, before the first `await`

    const diarization = this.#beginAnnotation(autoAnnotate, token); // rides along so the file is read once

    return this.#runPass(blob, {
      openSource: (source, hooks) => this.#openSource(source, hooks),
      transcription: {
        // `engine.transcribeFile` hides the transfer + progress-proxy.
        transcribeFile: (pcm, opts) =>
          this.#deps.engine.transcribeFile(pcm, opts?.onProgress, this.#language),
        coordinator: this.#coordinator,
      },
      onSegment: (segment) => {
        this.#deps.transcriptStore.append(segment);
      },
      onPhase: (phase) => this.#publish({ processing: { phase } }),
      diarization,
    })
      .then((pass) => {
        this.#adoptCoordinatorOutput(); // the import's own output too, whatever the coordinator ended up holding
        this.#publish({ phase: "finished" });
        this.#settleAnnotation(blob, pass, token); // inside the chain: a speaker-stage throw lands in the `catch` below
      })
      .catch((error: unknown) => {
        this.#clearAnnotation(token); // the run is over, so the speaker step is over too
        // A single failing range is contained in the range loop; what reaches here is a file that could not be opened.
        if (error instanceof AudioDecodeError) {
          // The screen names WHICH failure it was; `error.details` is already the preformatted diagnostics string.
          // `AUDIO_RANGE_READ_FAILED` cannot reach here structurally, but TypeScript can't prove that, so this
          // narrows defensively and still falls back to a visible, coded `IMPORT_FAILED` rather than a blank screen.
          if (error.code !== "AUDIO_RANGE_READ_FAILED") {
            this.#deps.onProblem(problemOf(error.code, { detail: error.details ?? error.message }));
          } else {
            this.#deps.onProblem(problemOf("IMPORT_FAILED", { detail: error.message }));
          }
          // eslint-disable-next-line no-console
          console.error("[import] decode failed:", error.message, error.cause, "\n", error.details);
        } else {
          this.#deps.onProblem(
            problemOf("IMPORT_FAILED", {
              detail: error instanceof Error ? error.message : undefined,
            }),
          );
        }
        this.#publish({ phase: "failed" });
      });
  }
}
