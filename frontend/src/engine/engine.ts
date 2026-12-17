/**
 * The model stack (CONTEXT.md **Engine** = Whisper transcription +
 * pyannote/WeSpeaker diarization) behind one deep module — the main-thread
 * HOST over the two model workers, distinct from the per-model
 * `WhisperEngine`/`DiarizationEngine`. The transcription worker is created
 * eagerly (constructor); the diarization worker lazily, on the first
 * `diarizer()` call (no GPU contention with the live Whisper worker —
 * KTD15). `stopLive()` resolves only after the worker's trailing `final`
 * block reaches `onSegment` — it falls out of awaiting `stop()` on the same
 * worker whose raw `message` listener fires synchronously first (see
 * `transcription.worker.ts`'s `stop()` doc). Workers can't run under Vitest,
 * so `EngineDeps` injects the worker factory and Comlink-wrap step.
 */
import * as Comlink from "comlink";
import type { DiagnosticsJournal } from "../diagnostics/journal";
import type { DiarizationWorkerApi } from "../diarization/diarizationWorkerApi";
import { t } from "../i18n";
import { isDiagnosticMessage } from "../worker/model/diagnosticMessage";
import type { TranscriptSegment } from "../worker/model/transcriptionEngine";
import type { TranscriptMessage, WorkerApi } from "../worker/model/transcriptionWorkerApi";
import { DiarizationHost, type Diarizer, reasonMessage } from "./diarizationHost";
import type { WorkerLike } from "./workerLike";

export type EngineStatus = "absent" | "downloading" | "ready" | "failed";

/**
 * Stall-watchdog budget for `load()`: reset on every `initialize` progress
 * tick; only fires after this many ms with zero ticks and no
 * resolution/rejection — a GPU-driver deadlock that hangs without crashing
 * the worker. Deliberately generous and NOT a download timeout: the one-time
 * model fetch may run as long as it keeps ticking, and GPU shader/kernel
 * compilation can legitimately run a good while with no ticks at all.
 */
const STALL_WATCHDOG_MS = 180_000;

/** The `useSyncExternalStore` snapshot — same shape/discipline as `TranscriptStoreSnapshot`. A fresh object is handed out on every status/progress/error change. */
export interface EngineSnapshot {
  readonly status: EngineStatus;
  readonly progress: number;
  readonly error: string | null;
}

type Listener = () => void;

export type { Diarizer, WorkerLike };

export interface EngineDeps {
  /** Creates the transcription worker (called once, eagerly, in the constructor). Defaults to `new Worker(new URL('../worker/transcription.worker.ts', import.meta.url), { type: 'module' })`. */
  createTranscriptionWorker?: () => WorkerLike;
  /** Wraps the transcription worker's Comlink control channel. Defaults to `Comlink.wrap<WorkerApi>`. */
  wrapTranscriptionApi?: (worker: WorkerLike) => Comlink.Remote<WorkerApi>;
  /** Creates the diarization worker (called at most once, lazily, on the first `diarizer()`). Defaults to `new Worker(new URL('../diarization/diarization.worker.ts', import.meta.url), { type: 'module' })`. */
  createDiarizationWorker?: () => WorkerLike;
  /** Wraps the diarization worker's Comlink control channel. Defaults to `Comlink.wrap<DiarizationWorkerApi>`. */
  wrapDiarizationApi?: (worker: WorkerLike) => Comlink.Remote<DiarizationWorkerApi>;
  /** Reports whether the browser has WebGPU at all — checked at the top of `load()`, before the worker is asked to `initialize()`. Defaults to reading `navigator.gpu`, guarded by `typeof navigator` since Engine's own test suite runs under `environment: 'node'`. */
  hasWebGpu?: () => boolean;
  /** How long one diarization step may go unanswered before it is called stuck; defaults to the host's step budget (`DIARIZATION_STEP_WATCHDOG_MS` in `diarizationHost.ts`). Injected so a test need not wait fifteen minutes. */
  diarizationWatchdogMs?: number;
  /** How long the whole-recording `finishDiarization` clustering step may go unanswered before it is called stuck; defaults to `DIARIZATION_FINISH_WATCHDOG_MS` in `diarizationHost.ts`, a separate, larger budget because clustering runs over the whole recording. Injected so a test need not wait thirty minutes. */
  diarizationFinishWatchdogMs?: number;
  /** Where the Engine records `PCM_CHUNK_REJECTED`, and hands the journal to the diarization host, which records `MODEL_PREFETCH_FAILED`. Absent: nothing is recorded. */
  journal?: DiagnosticsJournal;
}

function defaultCreateTranscriptionWorker(): WorkerLike {
  return new Worker(new URL("../worker/transcription.worker.ts", import.meta.url), {
    type: "module",
  });
}

function defaultWrapTranscriptionApi(worker: WorkerLike): Comlink.Remote<WorkerApi> {
  return Comlink.wrap<WorkerApi>(worker as unknown as Comlink.Endpoint);
}

/** `navigator.gpu` isn't in the ambient DOM lib (no `@webgpu/types` dependency) — narrow cast. The `typeof navigator` guard is load-bearing: Engine's tests run under `environment: 'node'` (vitest.config.ts), where `navigator` isn't declared at all. */
function defaultHasWebGpu(): boolean {
  return (
    typeof navigator !== "undefined" && Boolean((navigator as Navigator & { gpu?: unknown }).gpu)
  );
}

/**
 * Main-thread host over the two model workers — see the file header for the
 * full design. One instance is constructed on `App`'s first render
 * (`engineRef`) and reused across recordings/imports/annotations for the
 * whole component lifetime; both workers die with the page. `dispose()` is
 * the explicit teardown for owners OUTSIDE a component (tests) — App
 * deliberately does NOT call it from an effect cleanup — doing so caused the
 * "model load stuck at 0 %" hang (see the `onSegment` wiring in
 * `sessionController.ts`).
 */
export class Engine {
  readonly #hasWebGpu: () => boolean;

  readonly #transcriptionWorker: WorkerLike;
  readonly #transcriptionApi: Comlink.Remote<WorkerApi>;
  readonly #onMessage: (event: MessageEvent) => void;
  readonly #onError: (event: MessageEvent) => void;

  readonly #diarization: DiarizationHost;

  #status: EngineStatus = "absent";
  #progress = 0;
  #error: string | null = null;
  #snapshot: EngineSnapshot = { status: "absent", progress: 0, error: null };
  readonly #listeners = new Set<Listener>();
  readonly #segmentListeners = new Set<(message: TranscriptMessage) => void>();

  // Stall-watchdog state for the CURRENT `load()` call. Instance-level (not a
  // `load()`-local closure) so `#onError` can reach in and tear both down
  // when a worker crash lands mid-load: without this, a dead worker's
  // `initialize()` promise never settles, leaking the stall timer and
  // letting it later fire and silently overwrite the crash's `failed`
  // status. `#loadSettled` starts `true`; `load()` flips it `false` for one
  // `initialize()` round-trip.
  #loadSettled = true;
  #stallTimer: ReturnType<typeof setTimeout> | undefined;

  /** `feedAudio` fires once per PCM chunk — journals a rejection at most once per live session, so a wedged/dead worker doesn't flood the journal per-chunk. Reset at the start of each `startLive()`. */
  #feedAudioErrorJournaled = false;

  readonly #journal: DiagnosticsJournal | undefined;

  constructor(deps: EngineDeps = {}) {
    this.#journal = deps.journal;
    this.#diarization = new DiarizationHost({
      createWorker: deps.createDiarizationWorker,
      wrapApi: deps.wrapDiarizationApi,
      watchdogMs: deps.diarizationWatchdogMs,
      finishWatchdogMs: deps.diarizationFinishWatchdogMs,
      journal: deps.journal,
      messages: {
        busy: () => t("annotation.workerBusy"),
        stalled: () => t("annotation.stalled"),
        workerRecreated: () => t("annotation.workerRecreated"),
      },
    });
    this.#hasWebGpu = deps.hasWebGpu ?? defaultHasWebGpu;

    const createTranscriptionWorker =
      deps.createTranscriptionWorker ?? defaultCreateTranscriptionWorker;
    const wrapTranscriptionApi = deps.wrapTranscriptionApi ?? defaultWrapTranscriptionApi;

    this.#transcriptionWorker = createTranscriptionWorker();
    this.#transcriptionApi = wrapTranscriptionApi(this.#transcriptionWorker);

    // The raw `final` block stream (see `transcription.worker.ts`'s header on
    // why this safely coexists with Comlink on the same worker endpoint).
    // Attached once, here, so it's live before the first `load()`/`start()`.
    this.#onMessage = (event) => {
      const data = (event as MessageEvent<unknown>).data;
      if (isDiagnosticMessage(data)) {
        this.#journal?.append(data.code, data.detail);
        return;
      }
      const message = data as TranscriptMessage | undefined;
      if (message?.type !== "final") return;
      for (const listener of this.#segmentListeners) listener(message);
    };
    this.#transcriptionWorker.addEventListener("message", this.#onMessage);

    // A worker that DIES (module-load failure, uncaught async throw) never
    // answers the in-flight Comlink call: `load()`'s `initialize()` promise
    // then stays pending forever and the UI sits at `downloading` 0 % with no
    // error at all — the silent failure mode that made the "model load
    // stuck at 0 %" hang so expensive to diagnose. Engine otherwise only listens for `'message'`. Surfacing the
    // crash as `failed` turns it into the ErrorScreen (with retry) instead.
    this.#onError = (event) => {
      const detail = (event as unknown as Partial<ErrorEvent>).message;
      // `#finishLoad` (not a bare `#publish`) so a crash mid-load also tears
      // down the stall watchdog above — see its doc comment.
      this.#finishLoad({
        status: "failed",
        error: detail ? t("engine.workerCrashedDetail", { detail }) : t("engine.workerCrashed"),
      });
    };
    this.#transcriptionWorker.addEventListener("error", this.#onError);
  }

  // ─────────────────────── Readiness (useSyncExternalStore) ───────────────

  /** `useSyncExternalStore`'s `subscribe` — registers `listener` to be called after every status/progress/error change, returns an unsubscribe function. */
  subscribe = (listener: Listener): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  /** `useSyncExternalStore`'s `getSnapshot` — same object reference until the next change, a new one after. */
  getSnapshot = (): EngineSnapshot => this.#snapshot;

  #publish(patch: Partial<EngineSnapshot>): void {
    this.#status = patch.status ?? this.#status;
    this.#progress = patch.progress ?? this.#progress;
    if ("error" in patch) this.#error = patch.error ?? null;
    this.#snapshot = { status: this.#status, progress: this.#progress, error: this.#error };
    for (const listener of this.#listeners) listener();
  }

  /** (Re)arms the stall watchdog: clears any previous timer and starts a fresh `STALL_WATCHDOG_MS` countdown. Called once when `load()` starts and again on every progress tick. */
  #armStallTimer(): void {
    clearTimeout(this.#stallTimer);
    this.#stallTimer = setTimeout(() => {
      this.#finishLoad({
        status: "failed",
        error: t("engine.modelStalled"),
      });
    }, STALL_WATCHDOG_MS);
  }

  /** The single settle-path for an in-flight `load()`: latches `#loadSettled` (so a late resolve/reject/timer-fire from a since-superseded round-trip is a no-op) and clears the stall timer (no leak), then publishes. Used by `load()`'s own resolve/reject, the stall timer itself, and `#onError` (a crash mid-load). */
  #finishLoad(patch: Partial<EngineSnapshot>): void {
    this.#loadSettled = true;
    clearTimeout(this.#stallTimer);
    this.#stallTimer = undefined;
    this.#publish(patch);
  }

  /**
   * Drives the transcription readiness FSM: `absent`/`failed` →
   * `downloading` → `ready` (or → `failed` with `error` set, un-latching so a
   * later call can retry). IDEMPOTENT: a no-op while already `downloading`/
   * `ready`. Fire-and-forget; callers observe progress via `subscribe`/
   * `getSnapshot`, not this call's return.
   *
   * WebGPU is prechecked before the worker is asked to do anything — a
   * browser with no WebGPU would otherwise fail deep inside the pipeline
   * build after wasting a download. See `STALL_WATCHDOG_MS` for the timeout.
   */
  load(): void {
    if (this.#status === "downloading" || this.#status === "ready") return;
    if (!this.#hasWebGpu()) {
      this.#publish({
        status: "failed",
        error: t("engine.webgpuUnsupported"),
      });
      return;
    }
    this.#loadSettled = false;
    this.#publish({ status: "downloading", progress: 0, error: null });
    this.#armStallTimer();

    this.#transcriptionApi
      .initialize(
        Comlink.proxy((fraction: number) => {
          if (this.#loadSettled) return; // stray tick after a stall/crash already settled this round-trip
          this.#armStallTimer();
          this.#publish({ progress: fraction });
        }),
      )
      .then(() => {
        if (this.#loadSettled) return;
        this.#finishLoad({ status: "ready" });
        this.#diarization.prefetch();
      })
      .catch((error: unknown) => {
        if (this.#loadSettled) return;
        this.#finishLoad({
          status: "failed",
          error: reasonMessage(error),
        });
      });
  }

  // ───────────────────────────── Segment stream ────────────────────────────

  /** Subscribes to finalized `final` transcript blocks (hides the raw `postMessage` channel). Returns an unsubscribe function. */
  onSegment(cb: (message: TranscriptMessage) => void): () => void {
    this.#segmentListeners.add(cb);
    return () => {
      this.#segmentListeners.delete(cb);
    };
  }

  // ───────────────────────────── Live control ──────────────────────────────

  /**
   * Begins a new live pseudo-live block session. No-op if one is already running (mirrors `WorkerApi.start`). `language`: Whisper code (`'auto'` is a legacy sentinel that ends up as English — see `TranscribeOptions.language`).
   *
   * A failed `start()` is caught and published through the same `'failed'`
   * status `load()` uses, so the engine never looks alive while hearing
   * nothing.
   */
  startLive(language?: string): void {
    this.#feedAudioErrorJournaled = false; // fresh session, fresh right to log its first failure
    this.#transcriptionApi.start(language).catch((error: unknown) => {
      this.#publish({
        status: "failed",
        error: reasonMessage(error),
      });
    });
  }

  /**
   * Feeds one windowed chunk of 16 kHz mono PCM audio into the active live
   * session; hides the `Comlink.transfer`. A bound instance field (stable
   * identity, like `LiveCapture#getLevel`) so `liveCapture.start({ onPcm:
   * engine.feedAudio })` never needs a fresh closure per render.
   *
   * This fires once per audio chunk, so journaling every failure would
   * flood the journal; `#feedAudioErrorJournaled` caps it at one entry per session.
   */
  feedAudio = (chunk: Float32Array): void => {
    this.#transcriptionApi
      .feedAudio(Comlink.transfer(chunk, [chunk.buffer]))
      .catch((error: unknown) => {
        if (this.#feedAudioErrorJournaled) return;
        this.#feedAudioErrorJournaled = true;
        this.#journal?.append("PCM_CHUNK_REJECTED", reasonMessage(error));
      });
  };

  /**
   * Ends the current live session. Resolves only AFTER the worker's trailing
   * `final` block has been dispatched through `onSegment` — see the file
   * header's "stop-ordering invariant". Falls out of awaiting `stop()` on the
   * SAME worker whose raw `message` listener fires synchronously first.
   */
  async stopLive(): Promise<void> {
    await this.#transcriptionApi.stop();
  }

  /** Whole-file batch transcription for the import path; hides transfer + progress proxy. `language`: Whisper code (`'auto'` is a legacy sentinel that ends up as English — see `TranscribeOptions.language`). */
  transcribeFile(
    pcm: Float32Array,
    onProgress?: (fraction: number) => void,
    language?: string,
  ): Promise<TranscriptSegment[]> {
    return this.#transcriptionApi.transcribeFile(
      Comlink.transfer(pcm, [pcm.buffer]),
      onProgress ? Comlink.proxy(onProgress) : undefined,
      language,
    );
  }

  // ───────────────────────────── Diarization (lazy) ────────────────────────

  /** The lazily-created, Comlink-adapted diarization handle — see `DiarizationHost#handle`. */
  diarizer(): Diarizer {
    return this.#diarization.handle();
  }

  // ───────────────────────────────── Teardown ──────────────────────────────

  /** Terminates both worker lifecycles. The diarization worker is only terminated if `diarizer()` ever created it. NOT wired to a React effect cleanup — see the class comment. */
  dispose(): void {
    clearTimeout(this.#stallTimer); // no leaked watchdog if disposed mid-load
    this.#stallTimer = undefined;
    this.#transcriptionWorker.removeEventListener("message", this.#onMessage);
    this.#transcriptionWorker.removeEventListener("error", this.#onError);
    this.#transcriptionWorker.terminate();
    this.#diarization.dispose();
  }
}
