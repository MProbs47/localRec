import { vi } from "vitest";
import type { LiveCaptureStartOptions } from "../audio/liveCapture";
import type { FinishDiarizationOptions } from "../diarization/diarize";
import type { SpeakerTimeline } from "../diarization/types";
import type { Diarizer } from "../engine/engine";
import type { FileSink } from "../output/fileSink";
import { SessionStore } from "../storage/sessionStore";
import type { TranscriptSegment } from "../worker/model/transcriptionEngine";
import type { TranscriptionLanguage } from "../worker/model/transcriptionLanguage";
import type { TranscriptMessage } from "../worker/model/transcriptionWorkerApi";
import type {
  FinalSegment,
  RecorderStarter,
  RecordingCoordinatorDeps,
} from "./recordingCoordinator";
import {
  type CaptureLike,
  type CoordinatorLike,
  type EngineLike,
  SessionController,
  type SessionControllerDeps,
  type TranscriptStoreLike,
} from "./sessionController";

// --- A deferred promise, resolved/rejected by hand — the only way to hold a
// window open (a race, an ordering) with no DOM to drive a second user
// event into it. ---------------------------------------------------------

export function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// --- Fakes -------------------------------------------------------------

/**
 * The diarization handle `Engine` hands out lazily. Hand-built like every
 * other collaborator here: the real one wraps a Comlink proxy over a worker
 * that cannot be loaded in Vitest at all.
 */
function fakeDiarizer(): Diarizer & {
  calls: { finishOptions: FinishDiarizationOptions[] };
} {
  const calls = { finishOptions: [] as FinishDiarizationOptions[] };
  return {
    calls,
    initialize: vi.fn(async () => {}),
    beginRangedDiarization: vi.fn(async () => "diarization-run-1"),
    segmentAndEmbedRange: vi.fn(async () => {}),
    finishDiarization: vi.fn(async (_token: string, options: FinishDiarizationOptions) => {
      calls.finishOptions.push(options);
      return [] as SpeakerTimeline;
    }),
  } as unknown as Diarizer & { calls: { finishOptions: FinishDiarizationOptions[] } };
}

export class FakeEngine implements EngineLike {
  readonly #listeners = new Set<(message: TranscriptMessage) => void>();
  disposeCalls = 0;
  readonly feedAudioCalls: Float32Array[] = [];
  readonly startLiveCalls: Array<TranscriptionLanguage> = [];
  stopLiveCalls = 0;
  readonly transcribeFileCalls: Array<{ pcm: Float32Array; language: TranscriptionLanguage }> = [];

  /** Test hook: fired synchronously from `startLive`, before the call is recorded — lets a test push into a shared order array without touching production code. */
  onStartLive: () => void = () => {};
  /** Test hook: the overridable async body of `stopLive` — a `Deferred` here is what holds the stop-ordering/race windows open. */
  stopLiveImpl: () => Promise<void> = async () => {};
  transcribeFileImpl: (
    pcm: Float32Array,
    language: TranscriptionLanguage,
  ) => Promise<TranscriptSegment[]> = async () => [];
  /** One handle for the whole fake Engine, like the real one's construct-once-reuse. */
  readonly diarizerHandle = fakeDiarizer();
  diarizerCalls = 0;

  diarizer(): Diarizer {
    this.diarizerCalls += 1;
    return this.diarizerHandle;
  }

  onSegment(cb: (message: TranscriptMessage) => void): () => void {
    this.#listeners.add(cb);
    return () => {
      this.#listeners.delete(cb);
    };
  }

  emit(message: TranscriptMessage): void {
    for (const listener of this.#listeners) listener(message);
  }

  /** Not part of `EngineLike` — the real `Engine` has it; the test asserts it is never reached through the controller. */
  dispose(): void {
    this.disposeCalls += 1;
  }

  feedAudio = (pcm: Float32Array): void => {
    this.feedAudioCalls.push(pcm);
  };

  startLive(language: TranscriptionLanguage): void {
    this.onStartLive();
    this.startLiveCalls.push(language);
  }

  async stopLive(): Promise<void> {
    this.stopLiveCalls += 1;
    return this.stopLiveImpl();
  }

  async transcribeFile(
    pcm: Float32Array,
    language: TranscriptionLanguage,
  ): Promise<TranscriptSegment[]> {
    this.transcribeFileCalls.push({ pcm, language });
    return this.transcribeFileImpl(pcm, language);
  }
}

export class FakeTranscriptStore implements TranscriptStoreLike {
  readonly appended: FinalSegment[] = [];
  resetCalls = 0;

  append(segment: FinalSegment): unknown {
    this.appended.push(segment);
    return segment;
  }

  reset(): void {
    this.resetCalls += 1;
    this.appended.length = 0;
  }

  /** What a speaker pass aligns against — the same array `append`/`reset` maintain, as the real store does. */
  getSnapshot(): { readonly segments: readonly FinalSegment[] } {
    return { segments: this.appended };
  }
}

export class FakeCoordinator implements CoordinatorLike {
  sink: FileSink | null = null;
  outputName: string | null = null;
  baseName: string | null = "transkript-2026-12-18-1430";
  readonly handleFinalCalls: FinalSegment[] = [];
  startCalls = 0;
  stopCalls = 0;

  /** Test hooks, fired synchronously at the call, before the (possibly deferred) body runs. */
  onStart: () => void = () => {};
  onStop: () => void = () => {};
  startImpl: () => Promise<void> = async () => {};
  stopImpl: () => Promise<void> = async () => {};
  readRecordedAudioImpl: () => Promise<Blob | null> = async () => null;

  async start(_startRecorder: RecorderStarter): Promise<void> {
    this.onStart();
    this.startCalls += 1;
    return this.startImpl();
  }

  async stop(): Promise<void> {
    this.onStop();
    this.stopCalls += 1;
    return this.stopImpl();
  }

  async readRecordedAudio(): Promise<Blob | null> {
    return this.readRecordedAudioImpl();
  }

  async handleFinal(segment: FinalSegment): Promise<void> {
    this.handleFinalCalls.push(segment);
  }
}

export class FakeCapture implements CaptureLike {
  recordStream: MediaStream | null = null;
  stopCalls = 0;
  readonly startCalls: LiveCaptureStartOptions[] = [];

  onStart: () => void = () => {};
  startImpl: () => Promise<void> = async () => {};

  getLevel = (): number => 0;

  async start(options: LiveCaptureStartOptions): Promise<void> {
    this.onStart();
    this.startCalls.push(options);
    return this.startImpl();
  }

  stop(): void {
    this.stopCalls += 1;
  }
}

export function fakeSink(kind: "live-mirror" | "fallback", name: string | undefined): FileSink {
  return {
    kind,
    name,
    openFile: () => {
      throw new Error("not used by this suite");
    },
    readFile: () => {
      throw new Error("not used by this suite");
    },
  };
}

export function fakeMediaStream(trackCount: number): {
  stream: MediaStream;
  stops: Array<() => void>;
} {
  const stops = Array.from({ length: trackCount }, () => vi.fn());
  const tracks = stops.map((stop) => ({ stop }));
  return { stream: { getTracks: () => tracks } as unknown as MediaStream, stops };
}

export function makeController(overrides: Partial<SessionControllerDeps> = {}): {
  controller: SessionController;
  engine: FakeEngine;
  transcriptStore: FakeTranscriptStore;
  capture: FakeCapture;
  coordinator: FakeCoordinator;
  onProblem: ReturnType<typeof vi.fn>;
  clearProblem: ReturnType<typeof vi.fn>;
  coordinatorDeps: RecordingCoordinatorDeps;
} {
  const engine = new FakeEngine();
  const transcriptStore = new FakeTranscriptStore();
  const capture = new FakeCapture();
  const coordinator = new FakeCoordinator();
  const onProblem = vi.fn();
  const clearProblem = vi.fn();
  let coordinatorDeps!: RecordingCoordinatorDeps;

  const controller = new SessionController({
    engine,
    transcriptStore,
    sessionStore: new SessionStore(),
    wakeLock: null,
    onProblem,
    clearProblem,
    createCoordinator: (deps) => {
      coordinatorDeps = deps;
      return coordinator;
    },
    createCapture: () => capture,
    // Sensible no-op defaults so a test that isn't about mic/system-audio/the
    // recorder doesn't have to plumb all three through just to call start().
    getUserMedia: async () => fakeMediaStream(1).stream,
    captureSystemAudio: async () => fakeMediaStream(1).stream,
    startRecorder: () => null,
    runPass: async () => ({ rangeCount: 0, timeline: null, emptyRanges: 0, failedRanges: 0 }),
    ...overrides,
  });

  return {
    controller,
    engine,
    transcriptStore,
    capture,
    coordinator,
    onProblem,
    clearProblem,
    coordinatorDeps,
  };
}
