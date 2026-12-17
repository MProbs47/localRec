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
import { LiveCapture, type LiveCaptureStartOptions } from "../audio/liveCapture";
import type { PcmRangeSource } from "../audio/pcmRangeSource";
import { startOpusRecorder } from "../audio/recorder";
import { captureSystemAudio, SystemAudioError } from "../audio/systemAudio";
import { type Problem, type ProblemCode, problemOf } from "../diagnostics/problem";
import type { TimedTextSegment } from "../diarization/align";
import type { Diarizer } from "../engine/engine";
import type { FallbackSink, FileSink, FileSystemAccessSink } from "../output/fileSink";
import { createFileSink } from "../output/fileSink";
import type { WakeLockController } from "../runtime/wakeLock";
import type { SessionStore } from "../storage/sessionStore";
import type { TranscriptSegment } from "../worker/model/transcriptionEngine";
import type { TranscriptionLanguage } from "../worker/model/transcriptionLanguage";
import type { TranscriptMessage } from "../worker/model/transcriptionWorkerApi";
import type { ImportPhase } from "./importPipeline";
import { type PostHocRunDeps, type PostHocRunResult, postHocRun } from "./postHocRun";
import {
  type FinalSegment,
  type RecorderHandle,
  type RecorderStarter,
  RecordingCoordinator,
  type RecordingCoordinatorDeps,
} from "./recordingCoordinator";
import {
  type AnnotationState,
  INITIAL_ANNOTATION,
  type RunToken,
  SpeakerStage,
} from "./speakerStage";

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
  readonly #speakers: SpeakerStage;

  constructor(deps: SessionControllerDeps) {
    this.#deps = deps;

    this.#coordinator = (deps.createCoordinator ?? ((d) => new RecordingCoordinator(d)))({
      createSink: async () => this.#outputSink ?? this.#createAndRecordSink(),
      sessionStore: deps.sessionStore,
      wakeLock: deps.wakeLock,
      // A recording that is no longer being written says so while it happens.
      onPersistenceFailure: ({ what }) => {
        // Degraded severity keeps this from being pushed off the line by a
        // lesser problem. No `detail`: persistence errors may carry
        // filesystem paths, and the report is built for public pasting.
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
    this.#speakers.begin();
    return this.#runToken;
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

  /** The "recognise the speakers" intent — see `SpeakerStage.annotate`. */
  annotate(): Promise<void> {
    return this.#speakers.annotate();
  }

  /** Per session; a new run resets it with the rest of the speaker stage. */
  setSpeakerCount(count: number | null): void {
    this.#speakers.setSpeakerCount(count);
  }

  /** SD-2: a rename made in `SpeakerView` — see `SpeakerStage.renameSpeaker`. */
  renameSpeaker(speaker: number, name: string): void {
    this.#speakers.renameSpeaker(speaker, name);
  }

  /** Adopts a crash-recovered transcript onto the "stopped" screen. `App` owns the recovery scan; no `#beginSession()`, which would erase the very segments being landed. */
  adoptRecoveredTranscript(segments: readonly FinalSegment[]): void {
    for (const segment of segments) {
      this.#deps.transcriptStore.append(segment);
    }
    this.#publish({ phase: "finished" });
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
        this.#speakers.settleAnnotation(audio, null, token);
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
    } catch {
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

    const diarization = this.#speakers.beginAnnotation(autoAnnotate, token); // rides along so the file is read once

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
        this.#speakers.settleAnnotation(blob, pass, token); // inside the chain: a speaker-stage throw lands in the `catch` below
      })
      .catch((error: unknown) => {
        this.#speakers.clearAnnotation(token); // the run is over, so the speaker step is over too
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
