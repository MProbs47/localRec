import { vi } from "vitest";
import type { SessionRecord } from "./storage/sessionStore";

// Mocks. App does `new Engine()` / `new LiveCapture()` / `new
// RecordingCoordinator({...})` / `new SessionStore()` internally — each
// module is replaced wholesale with a controllable fake. The fakes are module
// exports here, loaded by the test file through
// `vi.mock(path, () => import("./App.main.fakes.harness"))`, so they do not
// close over the test file's own consts.

export class Engine {
  static instances: Engine[] = [];
  #listeners = new Set<() => void>();
  #segmentListeners = new Set<
    (m: { type: "final"; text: string; startMs: number; endMs: number }) => void
  >();
  snapshot: { status: string; progress: number; error: string | null } = {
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
    beginRangedDiarization: vi.fn(async () => {}),
    segmentAndEmbedRange: vi.fn(async () => {}),
    finishDiarization: vi.fn(async () => []),
  }));
  dispose = vi.fn();

  constructor() {
    Engine.instances.push(this);
  }

  setStatus(status: string, patch: { progress?: number; error?: string | null } = {}) {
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

export class LiveCapture {
  static instances: LiveCapture[] = [];
  start = vi.fn(async () => {});
  stop = vi.fn();
  getLevel = vi.fn(() => 0);
  recordStream: unknown = { id: "record-stream" };
  constructor() {
    LiveCapture.instances.push(this);
  }
}

export class RecordingCoordinator {
  static instances: RecordingCoordinator[] = [];
  outputName: string | null = "Testordner";
  baseName: string | null = "transkript-2026-12-18-1430";
  sink: unknown = null;
  deps: {
    onPersistenceFailure?: (failure: { what: "audio" | "transcript"; error: unknown }) => void;
  };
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
  constructor(deps: {
    onPersistenceFailure?: (failure: { what: "audio" | "transcript"; error: unknown }) => void;
  }) {
    this.deps = deps;
    RecordingCoordinator.instances.push(this);
  }
}

export class SessionStore {
  static instances: SessionStore[] = [];
  closeSession = vi.fn(async () => {});
  deleteAllSessions = vi.fn(async () => {});
  listActiveSessions = findCrashCandidates;
  constructor() {
    SessionStore.instances.push(this);
  }
}

export const findCrashCandidates = vi.fn(async (): Promise<SessionRecord[]> => []);
export const recoverSession = vi.fn(async () => null);

export class WakeLockController {
  start = vi.fn(async () => {});
  stop = vi.fn(async () => {});
  handleVisibilityChange = vi.fn(async () => {});
}
// null: App never constructs WakeLockController at all when the provider is
// absent — one fewer collaborator to fake.
export const getBrowserWakeLockProvider = vi.fn(() => null);

export function fakeAppendableFile() {
  return { append: vi.fn(async () => {}), close: vi.fn(async () => {}) };
}

export const createFileSink = vi.fn(async () => ({
  kind: "live-mirror",
  name: "Testordner",
  openFile: vi.fn(async () => fakeAppendableFile()),
}));
export const deleteFallbackArtifacts = vi.fn(async () => {});

export const startOpusRecorder = vi.fn(
  (_stream: unknown, options: { onChunk: (b: Blob) => void }) => {
    // Emits one chunk synchronously for structural fidelity with a real
    // MediaRecorder (chunks arrive during the session, not only at stop).
    // Goes nowhere in this suite — the coordinator mock
    // above passes its own no-op `onChunk`, and there is no
    // `recordedChunksRef` left to fill; the post-stop audio blob these
    // scenarios need comes from `readRecordedAudio` instead.
    options.onChunk(new Blob(["chunk"], { type: "audio/webm" }));
    return { stop: vi.fn() };
  },
);

export const postHocRun = vi.fn(async () => {});

export const runDiarization = vi.fn(async () => ({ aligned: [], timeline: [], diarized: true }));
export const resolveFinishOptions = vi.fn(() => ({
  clustering: { mode: "auto", distanceThreshold: 0.5 },
}));
export const diarizationResult = vi.fn((segments: unknown[], timeline: unknown) => ({
  aligned: segments,
  timeline,
  diarized: true,
}));
// The `error` argument is carried through deliberately: SD-3's whole point is
// that a skipped speaker step says WHY, and a fake that swallowed the reason
// would let that regress unnoticed.
export const diarizationFallback = vi.fn((segments: unknown[], error?: unknown) => ({
  aligned: segments,
  timeline: [],
  diarized: false,
  error,
}));

// Import mode's file dialog — `showOpenFilePicker` doesn't exist under jsdom
// and the `<input type=file>` fallback can't be driven meaningfully, so the
// picker itself is faked and the ORDER of the two steps is what gets tested.
export const pickAudioFile = vi.fn(async () => ({
  name: "sitzung.m4a",
  blob: new Blob(["audio"]),
}));

export const writeSpeakerTranscripts = vi.fn(async () => {});
