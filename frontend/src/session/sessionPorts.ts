import type { LiveCaptureStartOptions } from "../audio/liveCapture";
import type { PcmRangeSource } from "../audio/pcmRangeSource";
import type { Problem, ProblemCode } from "../diagnostics/problem";
import type { TimedTextSegment } from "../diarization/align";
import type { Diarizer } from "../engine/engine";
import type { FileSink } from "../output/fileSink";
import type { WakeLockController } from "../runtime/wakeLock";
import type { SessionStore } from "../storage/sessionStore";
import type { TranscriptSegment } from "../worker/model/transcriptionEngine";
import type { TranscriptionLanguage } from "../worker/model/transcriptionLanguage";
import type { TranscriptMessage } from "../worker/model/transcriptionWorkerApi";
import type { PostHocRunDeps, PostHocRunResult } from "./postHocRun";
import type {
  FinalSegment,
  RecorderHandle,
  RecorderStarter,
  RecordingCoordinatorDeps,
} from "./recordingCoordinator";

export interface EngineLike {
  onSegment(cb: (message: TranscriptMessage) => void): () => void;
  /** A bound field on the real `Engine`, so it can be handed straight to `LiveCapture`'s `onPcm`. */
  feedAudio: (pcm: Float32Array) => void;
  startLive(language: TranscriptionLanguage): void;
  stopLive(): Promise<void>;
  transcribeFile(pcm: Float32Array, language: TranscriptionLanguage): Promise<TranscriptSegment[]>;
  diarizer(): Diarizer;
}

export interface TranscriptStoreLike {
  /** `TranscriptStore` returns the stored segment; the controller ignores it. */
  append(segment: FinalSegment): unknown;
  /** A fresh transcript for a new run — every entry point resets before its first `await`. */
  reset(): void;
  /** The transcript currently on screen — what the speaker pass aligns against. Bounded (R14): past `DISPLAY_CAP` the oldest rows are gone, so the speaker export inherits that window. */
  getSnapshot(): { readonly segments: readonly TimedTextSegment[] } | null;
}

export interface CoordinatorLike {
  readonly sink: FileSink | null;
  readonly outputName: string | null;
  /** The current Run's base name for its output files; `null` before the first `start()`. */
  readonly baseName: string | null;
  start(startRecorder: RecorderStarter): Promise<void>;
  stop(): Promise<void>;
  readRecordedAudio(): Promise<Blob | null>;
  handleFinal(segment: FinalSegment): Promise<void>;
}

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
  openSource?: (blob: Blob) => Promise<PcmRangeSource>;
}
