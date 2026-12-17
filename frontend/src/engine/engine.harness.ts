import { vi } from "vitest";
import type { DiagnosticsJournal } from "../diagnostics/journal";
import type { TranscriptMessage } from "../worker/model/transcriptionWorkerApi";
import { Engine, type EngineDeps, type WorkerLike } from "./engine";

/** A fake `WorkerLike` that captures its `message`/`error` listeners so a test can drive them directly (simulating the worker's raw `postMessage`, resp. a worker crash). */
function fakeWorker(): WorkerLike & {
  dispatch: (message: TranscriptMessage) => void;
  crash: (message?: string) => void;
  terminate: ReturnType<typeof vi.fn<() => void>>;
  removeEventListener: ReturnType<
    typeof vi.fn<(type: string, listener: (event: MessageEvent) => void) => void>
  >;
} {
  // Keyed by event type: `Engine` registers both `message` and `error`, and a
  // single-slot listener would let the later one clobber the former.
  const listeners = new Map<string, (event: MessageEvent) => void>();
  return {
    addEventListener: vi.fn((type: string, l: (event: MessageEvent) => void) => {
      listeners.set(type, l);
    }),
    removeEventListener: vi.fn(),
    terminate: vi.fn<() => void>(),
    dispatch(message: TranscriptMessage) {
      listeners.get("message")?.({ data: message } as MessageEvent);
    },
    crash(message?: string) {
      listeners.get("error")?.({ message } as unknown as MessageEvent);
    },
  };
}

export interface FakeTranscriptionApi {
  initialize: ReturnType<typeof vi.fn>;
  start: ReturnType<typeof vi.fn>;
  feedAudio: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  transcribeFile: ReturnType<typeof vi.fn>;
}

export function fakeTranscriptionApi(): FakeTranscriptionApi {
  return {
    initialize: vi.fn(async () => {}),
    // Comlink always hands back a Promise for a proxied async method — `start`/
    // `feedAudio` resolving synchronously-looking-`undefined` was never a real
    // shape, just an untested one (finding #10a: `Engine` used to `void` these
    // without a `.catch`, so no test ever needed them to look like a Promise).
    start: vi.fn(async () => {}),
    feedAudio: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    transcribeFile: vi.fn(async () => []),
  };
}

export interface FakeDiarizationApi {
  initialize: ReturnType<typeof vi.fn>;
  beginRangedDiarization: ReturnType<typeof vi.fn>;
  segmentAndEmbedRange: ReturnType<typeof vi.fn>;
  finishDiarization: ReturnType<typeof vi.fn>;
}

export function fakeDiarizationApi(): FakeDiarizationApi {
  return {
    initialize: vi.fn(async () => {}),
    beginRangedDiarization: vi.fn(async () => "run-1"),
    segmentAndEmbedRange: vi.fn(async () => {}),
    finishDiarization: vi.fn(async () => []),
  };
}

/** Builds a fully-faked `Engine` — a captured transcription worker/api and a factory for a fresh diarization worker/api per call (Engine only ever calls it once, lazily). `hasWebGpu` defaults to `() => true`: Engine's tests run under `environment: 'node'` (no real `navigator`), and the default WebGPU precheck would otherwise fail every existing `load()` test — the happy path here mirrors "WebGPU present", the common case; the precheck's own describe block below overrides it. */
export function buildEngine(overrides?: {
  transcriptionApi?: FakeTranscriptionApi;
  diarizationApi?: FakeDiarizationApi;
  hasWebGpu?: () => boolean;
  diarizationWatchdogMs?: number;
  diarizationFinishWatchdogMs?: number;
  journal?: DiagnosticsJournal;
}) {
  const transcriptionWorker = fakeWorker();
  const transcriptionApi = overrides?.transcriptionApi ?? fakeTranscriptionApi();
  // Pre-create the FIRST diarization worker eagerly (mirrors the old fixed
  // `diarizationWorker` fixture — a plain unused object is harmless, and
  // tests that never call `diarizer()` still need something to assert
  // `.terminate` was never called on). Every diarization-worker CREATION
  // past the first (i.e. `#recreateDiarizationWorker` building a fresh one
  // after a stall) lazily appends a new fake — the stall-recreation tests
  // below need to tell that second worker apart from the first.
  const diarizationWorkers: ReturnType<typeof fakeWorker>[] = [fakeWorker()];
  let diarizationWorkersCreated = 0;
  const createDiarizationWorker = () => {
    let worker = diarizationWorkers[diarizationWorkersCreated];
    if (worker === undefined) {
      worker = fakeWorker();
      diarizationWorkers[diarizationWorkersCreated] = worker;
    }
    diarizationWorkersCreated += 1;
    return worker;
  };
  const diarizationApi = overrides?.diarizationApi ?? fakeDiarizationApi();

  const deps: EngineDeps = {
    createTranscriptionWorker: () => transcriptionWorker,
    wrapTranscriptionApi: () =>
      transcriptionApi as unknown as ReturnType<NonNullable<EngineDeps["wrapTranscriptionApi"]>>,
    createDiarizationWorker,
    wrapDiarizationApi: () =>
      diarizationApi as unknown as ReturnType<NonNullable<EngineDeps["wrapDiarizationApi"]>>,
    hasWebGpu: overrides?.hasWebGpu ?? (() => true),
    diarizationWatchdogMs: overrides?.diarizationWatchdogMs,
    diarizationFinishWatchdogMs: overrides?.diarizationFinishWatchdogMs,
    journal: overrides?.journal,
  };
  const engine = new Engine(deps);
  return {
    engine,
    transcriptionWorker,
    transcriptionApi,
    // Back-compat for every existing test: `diarizer()` is called at most
    // once before any stall, so "the" diarization worker is the first one
    // built — same object the old fixed-`diarizationWorker` field used to be.
    get diarizationWorker() {
      return diarizationWorkers[0];
    },
    diarizationWorkers,
    diarizationApi,
  };
}
