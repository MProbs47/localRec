/**
 * `SessionController` — the aggregate root of a Recording Session
 * (`CONTEXT.md`), its capture half (drives `RecordingCoordinator` and
 * `LiveCapture`, serializes start/stop/import/annotate). A speaker pass
 * carries a `RunToken` at each step so a step from a superseded run is
 * rejected rather than counted into the current one. Only a `Problem` and a
 * `SessionSnapshot` cross out to the UI; nothing is ever written back in.
 */

import { AudioDecodeError } from "../audio/audioDecode";
import { openProductionRangeSource } from "../audio/fileRangeReader";
import { LiveCapture } from "../audio/liveCapture";
import type { PcmRangeSource } from "../audio/pcmRangeSource";
import { captureSystemAudio } from "../audio/systemAudio";
import { type Problem, problemOf } from "../diagnostics/problem";
import type { FallbackSink, FileSink, FileSystemAccessSink } from "../output/fileSink";
import { createFileSink } from "../output/fileSink";
import type { TranscriptionLanguage } from "../worker/model/transcriptionLanguage";
import type { ImportPhase } from "./importPipeline";
import { type PostHocRunDeps, type PostHocRunResult, postHocRun } from "./postHocRun";
import { type FinalSegment, RecordingCoordinator } from "./recordingCoordinator";
import type { CaptureLike, CoordinatorLike, SessionControllerDeps } from "./sessionPorts";
import {
  type AnnotationState,
  INITIAL_ANNOTATION,
  type RunToken,
  SpeakerStage,
} from "./speakerStage";
import { type StartPathPorts, startMeeting, startRecord } from "./startPaths";

export type {
  CaptureLike,
  CoordinatorLike,
  EngineLike,
  SessionControllerDeps,
  TranscriptStoreLike,
} from "./sessionPorts";
export type { AnnotationState } from "./speakerStage";

/** Says a pass's coverage gaps out loud once, at the end. Shared by both post-hoc passes; a failed range is reported last, winning the one-message channel. */
export function reportPassGaps(
  pass: Pick<
    PostHocRunResult,
    "emptyRanges" | "failedRanges" | "rangeCount" | "firstFailureDetails"
  >,
  report: (p: Problem) => void,
): void {
  if (pass.emptyRanges > 0) {
    report(
      problemOf("RANGE_EMPTY", { context: { count: pass.emptyRanges, total: pass.rangeCount } }),
    );
  }
  if (pass.failedRanges > 0) {
    report(
      problemOf("RANGE_FAILED", {
        detail: pass.firstFailureDetails,
        context: { count: pass.failedRanges, total: pass.rangeCount },
      }),
    );
  }
}

export interface SessionSnapshot {
  readonly busy: boolean;
  /** `'finished'` covers a stopped recording and a finished import; `'failed'` is only an unreadable import. */
  readonly phase: "idle" | "recording" | "processing" | "finished" | "failed";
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

/** `'start-failed'` is a named override: in meeting mode `'capture-failed'` already means system-audio capture failed. */
export type StartOutcome =
  | "started"
  | "rejected"
  | "mic-denied"
  | "start-failed"
  | "no-system-audio"
  | "cancelled"
  | "capture-failed";

type Listener = () => void;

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
  /** Reused so a recording start doesn't re-prompt the picker. */
  #outputSink: FileSink | null = null;
  #mode: "record" | "meeting" = "record";
  #language: TranscriptionLanguage | undefined;
  /** Every entry point mints a new one in `#beginSession()`, invalidating every earlier one. */
  #runToken: RunToken = "run-0";
  #runSequence = 0;
  readonly #speakers: SpeakerStage;

  constructor(deps: SessionControllerDeps) {
    this.#deps = deps;

    this.#coordinator = (deps.createCoordinator ?? ((d) => new RecordingCoordinator(d)))({
      createSink: async () => this.#outputSink ?? this.#createAndRecordSink(),
      sessionStore: deps.sessionStore,
      wakeLock: deps.wakeLock,
      onPersistenceFailure: ({ what }) => {
        // No `detail`: persistence errors may carry filesystem paths, and the report is built for public pasting.
        deps.onProblem(
          problemOf(what === "audio" ? "AUDIO_WRITE_FAILED" : "TRANSCRIPT_WRITE_FAILED"),
        );
      },
    });
    this.#capture = (deps.createCapture ?? (() => new LiveCapture()))();
    this.#speakers = new SpeakerStage({
      runToken: () => this.#runToken,
      annotation: () => this.#snapshot.annotation,
      publish: (annotation) => this.#publish({ annotation }),
      sink: () => this.#coordinator.sink,
      transcript: () =>
        (deps.transcriptStore.getSnapshot()?.segments ?? []).map((s) => ({
          text: s.text,
          startMs: s.startMs,
          endMs: s.endMs,
        })),
      diarizer: () => deps.engine.diarizer(),
      onProblem: deps.onProblem,
      reportGaps: (pass) => reportPassGaps(pass, deps.onProblem),
      clearProblem: deps.clearProblem,
      runPass: (blob, passDeps) => this.#runPass(blob, passDeps),
      openSource: (blob, hooks) => this.#openSource(blob, hooks),
    });
  }

  subscribe = (listener: Listener): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  getSnapshot = (): SessionSnapshot => this.#snapshot;

  getLevel = (): number => this.#capture.getLevel();

  #publish(patch: Partial<SessionSnapshot>): void {
    this.#snapshot = { ...this.#snapshot, ...patch };
    for (const listener of this.#listeners) listener();
  }

  /** Synchronous, so a pass of the previous session is stale from the first instant of the new one. */
  #beginSession(): RunToken {
    this.#runSequence += 1;
    this.#runToken = `run-${this.#runSequence}`;
    this.#speakers.begin();
    return this.#runToken;
  }

  /**
   * No `engine.dispose()` in the cleanup: `App` owns Engine as a singleton and `<StrictMode>` remounts
   * the dev cleanup; disposing would kill the worker the remount keeps, hanging the next start at 0%.
   */
  attach(): () => void {
    const unsubscribe = this.#deps.engine.onSegment((message) => {
      const segment = { text: message.text, startMs: message.startMs, endMs: message.endMs };
      this.#deps.transcriptStore.append(segment);
      // Fire-and-forget: failures are reported via `onPersistenceFailure`.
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

  /** Outside `#runExclusive` on purpose: a re-entrancy guard must not be held across a file picker (unbounded user deliberation). */
  async chooseOutputTarget(): Promise<{ chosen: boolean }> {
    let sink: FileSink;
    try {
      sink = await this.#createSink();
    } catch {
      return { chosen: false };
    }
    this.#outputSink = sink;
    this.#recordOutput(sink);
    return { chosen: true };
  }

  /** The COORDINATOR's retained sink is authoritative once a session has started. */
  #adoptCoordinatorOutput(): void {
    this.#publish({
      output: {
        chosen: true,
        name: this.#coordinator.outputName,
        isFallback: this.#coordinator.sink?.kind === "fallback",
      },
    });
  }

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

  /** Deliberately does not assign `#outputSink`. */
  async #createAndRecordSink(): Promise<FileSink> {
    const sink = await this.#createSink();
    this.#recordOutput(sink);
    return sink;
  }

  #recordOutput(sink: FileSink): void {
    this.#publish({
      output: { chosen: true, name: sink.name ?? null, isFallback: sink.kind === "fallback" },
    });
  }

  // Reads the SAME sink the post-hoc `-sprecher.*` files go through; deliberately not cached.
  collectDownloads = async (): Promise<Map<string, Blob>> => {
    const sink = this.#coordinator.sink;
    if (!sink) return new Map();
    if (sink.kind === "fallback") return (sink as FallbackSink).collectDownloads();
    const liveMirror = sink as FileSystemAccessSink;
    if (liveMirror.degraded) return liveMirror.collectFallbackDownloads();
    return new Map();
  };

  annotate(): Promise<void> {
    return this.#speakers.annotate();
  }

  setSpeakerCount(count: number | null): void {
    this.#speakers.setSpeakerCount(count);
  }

  renameSpeaker(speaker: number, name: string): void {
    this.#speakers.renameSpeaker(speaker, name);
  }

  /** No `#beginSession()`: it would erase the very segments being landed. */
  adoptRecoveredTranscript(segments: readonly FinalSegment[]): void {
    for (const segment of segments) {
      this.#deps.transcriptStore.append(segment);
    }
    this.#publish({ phase: "finished" });
  }

  /** Guard section is synchronous and ordered: startability, then phase precondition; no collaborator is touched when either refuses. */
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
      this.#publish({ phase: "idle" }); // before anything can fail: no stale 'finished'

      this.#deps.transcriptStore.reset();
      this.#beginSession();

      const ports = this.#startPorts();
      return options.mode === "meeting" ? startMeeting(ports) : startRecord(ports, this.#language);
    }, "rejected");
  }

  #startPorts(): StartPathPorts {
    const deps = this.#deps;
    return {
      capture: this.#capture,
      coordinator: this.#coordinator,
      getUserMedia: () => this.#getUserMedia(),
      captureSystemAudio: () => this.#captureSystemAudio(),
      startRecorder: deps.startRecorder,
      feedAudio: deps.engine.feedAudio,
      startLive: (language) => deps.engine.startLive(language),
      onProblem: deps.onProblem,
      adoptCoordinatorOutput: () => this.#adoptCoordinatorOutput(),
      publishRecording: () => this.#publish({ phase: "recording" }),
    };
  }

  async stop(): Promise<void> {
    return this.#runExclusive(async () => {
      if (this.#snapshot.phase !== "recording") return;
      const token = this.#runToken;
      const wasMeeting = this.#mode === "meeting";
      this.#capture.stop();

      if (wasMeeting) {
        // Record-only: transcribe after closing the `.webm`, but not the slow diarization (on demand).
        await this.#coordinator.stop();
        const audio = await this.#readRecordedAudio();
        if (audio) {
          // Not awaited: the synchronous `phase: 'processing'` inside makes a second meeting stop a no-op.
          void this.#runImport(audio, false);
        } else {
          this.#publish({ phase: "finished" });
        }
        return;
      }

      this.#publish({ phase: "finished", finalizing: true });
      // Order matters, do NOT parallelize: `stopLive()` resolves only after the trailing segment reaches
      // `coordinator.handleFinal`; only then may the coordinator drain and close the writers.
      try {
        await this.#deps.engine.stopLive();
        await this.#coordinator.stop();
      } finally {
        this.#publish({ finalizing: false });
      }

      const audio = await this.#readRecordedAudio();
      if (audio) {
        this.#speakers.settleAnnotation(audio, null, token);
      }
    }, undefined);
  }

  /** Reads a CLOSED file: before `stop()` resolved it fails instead of silently dropping the trailing chunk. Unreadable is a stop condition, not a fallback; `null` = no recorder ran. */
  async #readRecordedAudio(): Promise<Blob | null> {
    try {
      return (await this.#coordinator.readRecordedAudio()) ?? null;
    } catch {
      this.#deps.onProblem(problemOf("RECORDING_UNREADABLE"));
      return null;
    }
  }

  /** Auto-annotates: the user is sitting there, unlike the meeting path. Refuses silently outside `'idle'`/`'finished'`. */
  importAudio(blob: Blob, language: TranscriptionLanguage): Promise<void> {
    return this.#runExclusive(async () => {
      if (this.#snapshot.phase !== "idle" && this.#snapshot.phase !== "finished") return;
      this.#language = language;
      await this.#runImport(blob, true);
    }, undefined);
  }

  /** Shared by import and the meeting stop. Never rejects: every failure ends in `'failed'`; the meeting stop does not await it. */
  #runImport(blob: Blob, autoAnnotate: boolean): Promise<void> {
    this.#deps.transcriptStore.reset();
    const token = this.#beginSession();
    this.#publish({ phase: "processing", processing: { phase: "decoding" } }); // synchronous, before the first await

    const diarization = this.#speakers.beginAnnotation(autoAnnotate, token);

    return this.#runPass(blob, {
      openSource: (source, hooks) => this.#openSource(source, hooks),
      transcription: {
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
        this.#adoptCoordinatorOutput();
        this.#publish({ phase: "finished" });
        this.#speakers.settleAnnotation(blob, pass, token); // inside the chain: a speaker-stage throw lands in the `catch` below
      })
      .catch((error: unknown) => {
        this.#speakers.clearAnnotation(token);
        if (error instanceof AudioDecodeError) {
          // `AUDIO_RANGE_READ_FAILED` cannot reach here structurally; narrowed defensively to a coded `IMPORT_FAILED`, not a blank screen.
          if (error.code !== "AUDIO_RANGE_READ_FAILED") {
            this.#deps.onProblem(problemOf(error.code, { detail: error.details ?? error.message }));
          } else {
            this.#deps.onProblem(problemOf("IMPORT_FAILED", { detail: error.message }));
          }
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
