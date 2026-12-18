import { vi } from "vitest";
import type { LiveCaptureStartOptions, LiveCapture as RealLiveCapture } from "./audio/liveCapture";
import { alignTranscript, type TimedTextSegment } from "./diarization/align";
import type { EngineStatus, Engine as RealEngine } from "./engine/engine";
import type { FileSink } from "./output/fileSink";
import type { WakeLockController as RealWakeLockController } from "./runtime/wakeLock";
import type {
  RecordingCoordinator as RealRecordingCoordinator,
  RecordingCoordinatorDeps,
} from "./session/recordingCoordinator";
import type { SessionStore as RealSessionStore, SessionRecord } from "./storage/sessionStore";

// Mocks. App does `new Engine()` / `new LiveCapture()` / `new
// RecordingCoordinator({...})` / `new SessionStore()` internally — each
// module is replaced wholesale with a controllable fake. The fakes are module
// exports here, loaded by the test file through
// `vi.mock(path, () => import("./App.fakes.harness"))`, so they do not
// close over the test file's own consts.

export class Engine
  implements
    Pick<
      RealEngine,
      | "load"
      | "subscribe"
      | "getSnapshot"
      | "onSegment"
      | "startLive"
      | "feedAudio"
      | "stopLive"
      | "transcribeFile"
      | "diarizer"
      | "dispose"
    >
{
  static instances: Engine[] = [];
  #listeners = new Set<() => void>();
  #segmentListeners = new Set<
    (m: { type: "final"; text: string; startMs: number; endMs: number }) => void
  >();
  snapshot: { status: EngineStatus; progress: number; error: string | null } = {
    status: "absent",
    progress: 0,
    error: null,
  };
  load = vi.fn(() => this.setStatus("downloading", { progress: 0, error: null }));
  subscribe = (l: () => void) => {
    this.#listeners.add(l);
    return () => {
      this.#listeners.delete(l);
    };
  };
  getSnapshot = () => this.snapshot;
  onSegment = vi.fn(
    (cb: (m: { type: "final"; text: string; startMs: number; endMs: number }) => void) => {
      this.#segmentListeners.add(cb);
      return () => {
        this.#segmentListeners.delete(cb);
      };
    },
  );
  startLive = vi.fn();
  feedAudio = vi.fn();
  stopLive = vi.fn(async () => {});
  transcribeFile = vi.fn(async () => []);
  diarizer = vi.fn(() => ({
    initialize: vi.fn(async () => {}),
    beginRangedDiarization: vi.fn(async () => ""),
    segmentAndEmbedRange: vi.fn(async () => {}),
    finishDiarization: vi.fn(async () => []),
  }));
  dispose = vi.fn();

  constructor() {
    Engine.instances.push(this);
  }

  setStatus(status: EngineStatus, patch: { progress?: number; error?: string | null } = {}) {
    this.snapshot = {
      status,
      progress: patch.progress ?? this.snapshot.progress,
      error: patch.error ?? null,
    };
    this.#listeners.forEach((l) => {
      l();
    });
  }

  emitSegment(message: { text: string; startMs: number; endMs: number }) {
    this.#segmentListeners.forEach((cb) => {
      cb({ type: "final", ...message });
    });
  }
}

export class LiveCapture implements Pick<RealLiveCapture, "start" | "stop" | "getLevel"> {
  static instances: LiveCapture[] = [];
  start = vi.fn(async (_options: LiveCaptureStartOptions) => {});
  stop = vi.fn();
  getLevel = vi.fn(() => 0);
  recordStream = { id: "record-stream" } as MediaStream;
  constructor() {
    LiveCapture.instances.push(this);
  }
}

export class RecordingCoordinator
  implements
    Pick<
      RealRecordingCoordinator,
      "start" | "stop" | "handleFinal" | "readRecordedAudio" | "outputName" | "baseName" | "sink"
    >
{
  static instances: RecordingCoordinator[] = [];
  outputName: string | null = "Testordner";
  baseName: string | null = "transkript-2026-12-18-1430";
  sink: FileSink | null = null;
  deps: Pick<RecordingCoordinatorDeps, "onPersistenceFailure">;
  // Actually calls `startRecorder`, mirroring the real coordinator's
  // `this.#recorder = startRecorder(...)` (mock fidelity only).
  // `readRecordedAudio` below is what supplies the post-stop audio blob.
  start = vi.fn(async (startRecorder: (onChunk: (blob: Blob) => void) => unknown) => {
    startRecorder(() => {});
  });
  stop = vi.fn(async () => {});
  handleFinal = vi.fn(async () => {});
  readRecordedAudio = vi.fn(
    async (): Promise<Blob | null> => new Blob(["audio"], { type: "audio/webm" }),
  );
  constructor(deps: Pick<RecordingCoordinatorDeps, "onPersistenceFailure">) {
    this.deps = deps;
    RecordingCoordinator.instances.push(this);
  }
}

export class SessionStore
  implements Pick<RealSessionStore, "closeSession" | "deleteAllSessions" | "listActiveSessions">
{
  static instances: SessionStore[] = [];
  closeSession = vi.fn(async () => {});
  deleteAllSessions = vi.fn(async () => {});
  listActiveSessions = listActiveSessions;
  constructor() {
    SessionStore.instances.push(this);
  }
}

export const listActiveSessions = vi.fn(async (): Promise<SessionRecord[]> => []);
export const recoverSession = vi.fn(
  async () => null,
) satisfies typeof import("./storage/recovery").recoverSession;

export class WakeLockController
  implements Pick<RealWakeLockController, "start" | "stop" | "handleVisibilityChange">
{
  start = vi.fn(async () => {});
  stop = vi.fn(async () => {});
  handleVisibilityChange = vi.fn(async () => {});
}
// null: App never constructs WakeLockController at all when the provider is
// absent — one fewer collaborator to fake.
export const getBrowserWakeLockProvider = vi.fn(
  () => null,
) satisfies typeof import("./runtime/wakeLock").getBrowserWakeLockProvider;

export function fakeAppendableFile() {
  return { append: vi.fn(async () => {}), close: vi.fn(async () => {}) };
}

export const createFileSink = vi.fn(async () => ({
  kind: "live-mirror" as const,
  name: "Testordner",
  openFile: vi.fn(async () => fakeAppendableFile()),
  readFile: vi.fn(async () => new Blob(["audio"])),
})) satisfies typeof import("./output/fileSink").createFileSink;
export const deleteFallbackArtifacts = vi.fn(
  async () => {},
) satisfies typeof import("./output/fileSink").deleteFallbackArtifacts;

export const startOpusRecorder = vi.fn(
  (_stream: unknown, options: { onChunk: (b: Blob) => void }) => {
    // Emits one chunk synchronously for structural fidelity with a real
    // MediaRecorder (chunks arrive during the session, not only at stop).
    // Goes nowhere in this suite — the coordinator mock
    // above passes its own no-op `onChunk`, and there is no
    // `recordedChunksRef` left to fill; the post-stop audio blob these
    // scenarios need comes from `readRecordedAudio` instead.
    options.onChunk(new Blob(["chunk"], { type: "audio/webm" }));
    return { stop: vi.fn(async () => {}) };
  },
) satisfies typeof import("./audio/recorder").startOpusRecorder;

export const postHocRun = vi.fn(async () => ({
  rangeCount: 0,
  timeline: null,
  emptyRanges: 0,
  failedRanges: 0,
  diarizationError: null,
})) satisfies typeof import("./session/postHocRun").postHocRun;

export const runDiarization = vi.fn(async () => ({
  aligned: [],
  timeline: [],
  diarized: true,
})) satisfies typeof import("./session/diarizationRun").runDiarization;
export const resolveFinishOptions = vi.fn(() => ({
  clustering: { mode: "auto" as const, distanceThreshold: 0.5 },
})) satisfies typeof import("./session/diarizationRun").resolveFinishOptions;
export const diarizationResult = vi.fn(() => ({
  aligned: [],
  timeline: [],
  diarized: true,
})) satisfies typeof import("./session/diarizationRun").diarizationResult;
// The `error` argument is carried through deliberately: SD-3's whole point is
// that a skipped speaker step says WHY, and a fake that swallowed the reason
// would let that regress unnoticed.
export const diarizationFallback = vi.fn(
  (segments: readonly TimedTextSegment[], error?: unknown) => ({
    aligned: alignTranscript(segments, []),
    timeline: [],
    diarized: false,
    error,
  }),
) satisfies typeof import("./session/diarizationRun").diarizationFallback;

// Import mode's file dialog — `showOpenFilePicker` doesn't exist under jsdom
// and the `<input type=file>` fallback can't be driven meaningfully, so the
// picker itself is faked and the ORDER of the two steps is what gets tested.
export const pickAudioFile = vi.fn(async () => ({
  name: "sitzung.m4a",
  blob: new Blob(["audio"]),
})) satisfies typeof import("./input/audioFileSource").pickAudioFile;

export const writeSpeakerTranscripts = vi.fn(
  async () => {},
) satisfies typeof import("./output/writeSpeakerTranscripts").writeSpeakerTranscripts;
