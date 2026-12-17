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
import type { DiarizationWorkerApi } from "../diarization/diarization.worker";
import { t } from "../i18n";
import type { TranscriptSegment } from "../worker/model/transcriptionEngine";
import type { TranscriptMessage, WorkerApi } from "../worker/transcription.worker";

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

/**
 * How long ONE ranged diarization step (segment + embed a range) may go
 * without answering before it is called stuck (R20). Provisional and
 * deliberately generous — a watchdog firing during healthy work is worse
 * than none. Narrow it once real-hardware measurement exists; do not widen
 * it to silence a real stall.
 */
const DIARIZATION_STEP_WATCHDOG_MS = 900_000;

/**
 * How long the FINAL whole-recording clustering step (`finishDiarization`,
 * KTD6) may go without answering before it is called stuck. Its own,
 * larger budget: clustering is O(segments²) or worse over the whole
 * recording, not "one step" like `DIARIZATION_STEP_WATCHDOG_MS`. Provisional
 * and deliberately generous, same posture as that constant — narrow once
 * real-hardware measurement exists, do not widen to silence a real stall.
 */
const DIARIZATION_FINISH_WATCHDOG_MS = 1_800_000;

/** The `useSyncExternalStore` snapshot — same shape/discipline as `TranscriptStoreSnapshot`. A fresh object is handed out on every status/progress/error change. */
export interface EngineSnapshot {
  readonly status: EngineStatus;
  readonly progress: number;
  readonly error: string | null;
}

type Listener = () => void;

/**
 * The lazily-created, Comlink-adapted diarization handle around the raw
 * `DiarizationWorkerApi` remote (`initialize` plus the ranged trio, with the
 * transfer/proxy already applied). Returned by `diarizer()`.
 */
export type Diarizer = Pick<
  DiarizationWorkerApi,
  "initialize" | "beginRangedDiarization" | "segmentAndEmbedRange" | "finishDiarization"
>;

/** The narrow slice of `Worker` this module calls directly. A real `Worker` satisfies this structurally; tests inject a fake that can also drive the raw `message` channel. */
export interface WorkerLike {
  addEventListener(type: string, listener: (event: MessageEvent) => void): void;
  removeEventListener(type: string, listener: (event: MessageEvent) => void): void;
  terminate(): void;
}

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
  /** How long one diarization step may go unanswered before it is called stuck; defaults to `DIARIZATION_STEP_WATCHDOG_MS`. Injected so a test need not wait fifteen minutes. */
  diarizationWatchdogMs?: number;
  /** How long the whole-recording `finishDiarization` clustering step may go unanswered before it is called stuck; defaults to `DIARIZATION_FINISH_WATCHDOG_MS`. Separate from `diarizationWatchdogMs` — see that constant's doc comment for why clustering needs its own, larger budget. Injected so a test need not wait thirty minutes. */
  diarizationFinishWatchdogMs?: number;
  /** Where the Engine records its two diagnostic events (`PCM_CHUNK_REJECTED`, `MODEL_PREFETCH_FAILED`). Absent: the Engine records nothing. */
  journal?: DiagnosticsJournal;
}

function reasonMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

function defaultCreateTranscriptionWorker(): WorkerLike {
  return new Worker(new URL("../worker/transcription.worker.ts", import.meta.url), {
    type: "module",
  });
}

function defaultWrapTranscriptionApi(worker: WorkerLike): Comlink.Remote<WorkerApi> {
  return Comlink.wrap<WorkerApi>(worker as unknown as Comlink.Endpoint);
}

function defaultCreateDiarizationWorker(): WorkerLike {
  return new Worker(new URL("../diarization/diarization.worker.ts", import.meta.url), {
    type: "module",
  });
}

function defaultWrapDiarizationApi(worker: WorkerLike): Comlink.Remote<DiarizationWorkerApi> {
  return Comlink.wrap<DiarizationWorkerApi>(worker as unknown as Comlink.Endpoint);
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
  readonly #createDiarizationWorker: () => WorkerLike;
  readonly #wrapDiarizationApi: (worker: WorkerLike) => Comlink.Remote<DiarizationWorkerApi>;
  readonly #hasWebGpu: () => boolean;

  readonly #transcriptionWorker: WorkerLike;
  readonly #transcriptionApi: Comlink.Remote<WorkerApi>;
  readonly #onMessage: (event: MessageEvent) => void;
  readonly #onError: (event: MessageEvent) => void;

  #diarizationWorker: WorkerLike | null = null;
  /** Latches `#prefetchDiarizationModels` to one attempt per Engine, so a retried `load()` after a failure doesn't stack downloads. */
  #diarizationPrefetched = false;
  #diarizer: Diarizer | null = null;
  /** Reject-callbacks for the diarization steps currently awaiting the worker — see `#onDiarizationError`. */
  readonly #diarizationInFlight = new Set<(error: unknown) => void>();
  readonly #diarizationWatchdogMs: number;
  readonly #diarizationFinishWatchdogMs: number;
  /**
   * Tracks the WORKER, not the caller: `true` from the moment a watched
   * diarization call is handed to the worker until the UNDERLYING Comlink
   * promise actually settles — deliberately NOT until `#watchDiarization`'s
   * watchdog gives up and rejects, or a caller retry could start a second
   * run on a worker still busy with an abandoned first one (two ranged-
   * diarizer passes cannot share one ORT session). `beginRangedDiarization`
   * is the sole enforcement point since it is the only call that starts a
   * new run. Cleared by `#watchDiarization`'s own settle handlers, by
   * `#onDiarizationError`'s `fail()`, and by the watchdog's timeout branch
   * via `#recreateDiarizationWorker`.
   */
  #diarizationBusy = false;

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
  #feedAudioErrorLogged = false;

  readonly #journal: DiagnosticsJournal | undefined;

  constructor(deps: EngineDeps = {}) {
    this.#journal = deps.journal;
    this.#createDiarizationWorker = deps.createDiarizationWorker ?? defaultCreateDiarizationWorker;
    this.#wrapDiarizationApi = deps.wrapDiarizationApi ?? defaultWrapDiarizationApi;
    this.#hasWebGpu = deps.hasWebGpu ?? defaultHasWebGpu;
    this.#diarizationWatchdogMs = deps.diarizationWatchdogMs ?? DIARIZATION_STEP_WATCHDOG_MS;
    this.#diarizationFinishWatchdogMs =
      deps.diarizationFinishWatchdogMs ?? DIARIZATION_FINISH_WATCHDOG_MS;

    const createTranscriptionWorker =
      deps.createTranscriptionWorker ?? defaultCreateTranscriptionWorker;
    const wrapTranscriptionApi = deps.wrapTranscriptionApi ?? defaultWrapTranscriptionApi;

    this.#transcriptionWorker = createTranscriptionWorker();
    this.#transcriptionApi = wrapTranscriptionApi(this.#transcriptionWorker);

    // The raw `final` block stream (see `transcription.worker.ts`'s header on
    // why this safely coexists with Comlink on the same worker endpoint).
    // Attached once, here, so it's live before the first `load()`/`start()`.
    this.#onMessage = (event) => {
      const message = (event as MessageEvent<TranscriptMessage>).data;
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
        this.#prefetchDiarizationModels();
      })
      .catch((error: unknown) => {
        if (this.#loadSettled) return;
        this.#finishLoad({
          status: "failed",
          error: error instanceof Error ? error.message : String(error),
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
    this.#feedAudioErrorLogged = false; // fresh session, fresh right to log its first failure
    this.#transcriptionApi.start(language).catch((error: unknown) => {
      this.#publish({
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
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
   * flood the journal; `#feedAudioErrorLogged` caps it at one entry per session.
   */
  feedAudio = (chunk: Float32Array): void => {
    this.#transcriptionApi
      .feedAudio(Comlink.transfer(chunk, [chunk.buffer]))
      .catch((error: unknown) => {
        if (this.#feedAudioErrorLogged) return;
        this.#feedAudioErrorLogged = true;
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

  // ──────────────────────── Diarization model prefetch ─────────────────────

  /**
   * Pulls the ~40 MB diarization model set down as soon as transcription is
   * ready, so the Offline Promise holds for the WHOLE app, not just
   * transcription — without this, the first "detect speakers" press after
   * going offline would hit a raw network error.
   *
   * Deliberately does not gate readiness: fires AFTER `#finishLoad`
   * publishes `ready`, and a failure is swallowed with a journal entry (SD-3 —
   * an optional feature must never keep the app from starting). The lazy
   * path in `diarizationRun.ts` remains the fallback if this prefetch fails.
   */
  #prefetchDiarizationModels(): void {
    if (this.#diarizationPrefetched) return;
    this.#diarizationPrefetched = true;

    // No progress reporting: the UI already says `ready`, and a second bar
    // there would suggest the app is not usable yet, which it is.
    this.diarizer()
      .initialize(() => {})
      .catch((error: unknown) => {
        // The app stays usable; speaker detection then needs the network on
        // its first run (offline it reports SD-3 instead).
        this.#journal?.append("MODEL_PREFETCH_FAILED", reasonMessage(error));
      });
  }

  // ───────────────────────────── Diarization (lazy) ────────────────────────

  /**
   * The lazily-created, Comlink-adapted diarization handle. Creates the
   * diarization worker on the FIRST call (never during recording — KTD15,
   * no GPU contention with the live Whisper worker); every later call
   * returns the same handle. The diarization RUN orchestration
   * (decode/align/generation-guard) stays with the caller.
   *
   * No stall watchdog here: unlike transcription's `load()`, Engine doesn't
   * own a readiness FSM for diarization — `initialize()` is handed back to
   * the caller (`diarizationRun.ts`), which awaits it directly, so Engine
   * never sees that promise settle.
   */
  diarizer(): Diarizer {
    if (!this.#diarizer) {
      const worker = this.#createDiarizationWorker();
      this.#diarizationWorker = worker;
      // Without an `'error'` listener a worker that dies outright is silent:
      // the pending Comlink promise never settles and the speaker step spins
      // forever (R20). The rejection below turns that into a message.
      worker.addEventListener("error", this.#onDiarizationError);
      const remote = this.#wrapDiarizationApi(worker);
      this.#diarizer = {
        initialize: (onProgress) =>
          this.#watchDiarization(
            remote.initialize(Comlink.proxy(onProgress)),
            this.#diarizationWatchdogMs,
          ),
        // The one call that starts a NEW run (`App.tsx`'s `runAnnotation`/
        // `processAudioBlob` only ever call this to BEGIN a pass, never
        // mid-run) — see `#diarizationBusy`'s doc comment for why gating just
        // this call is enough to stop a retry from starting a second run on a
        // worker still busy with an abandoned first one.
        beginRangedDiarization: (options) => {
          if (this.#diarizationBusy) {
            // Localised, like `annotation.stalled` below: a failed speaker
            // pass's message goes straight on screen (`annotationProblem` →
            // `StoppedScreen`), so an English sentence here would reach a
            // German (or French, or Italian…) user unfiltered.
            return Promise.reject(new Error(t("annotation.workerBusy")));
          }
          return this.#watchDiarization(
            remote.beginRangedDiarization(options),
            this.#diarizationWatchdogMs,
          );
        },
        // Transfers, like every other PCM hand-off here: the worker owns the
        // buffer from this point. A caller that also needs the range must hand
        // this one a COPY — see `postHocRun`.
        segmentAndEmbedRange: (token, pcm, rangeStartMs) =>
          this.#watchDiarization(
            remote.segmentAndEmbedRange(token, Comlink.transfer(pcm, [pcm.buffer]), rangeStartMs),
            this.#diarizationWatchdogMs,
          ),
        // Its own, larger budget (`DIARIZATION_FINISH_WATCHDOG_MS`) — see that
        // constant's doc comment for why the per-range budget above is not
        // obviously right for a whole-recording clustering pass.
        finishDiarization: (token, options) =>
          this.#watchDiarization(
            remote.finishDiarization(token, options),
            this.#diarizationFinishWatchdogMs,
          ),
      };
    }
    return this.#diarizer;
  }

  /** Rejects every in-flight diarization step when the worker dies, instead of leaving them pending forever. Shared with `#recreateDiarizationWorker`'s deliberate teardown after a stall — both are "this worker will never answer again" events. */
  readonly #onDiarizationError = (event: MessageEvent | Event): void => {
    const message =
      (event as unknown as { message?: string }).message ?? "diarization worker crashed";
    this.#failAllDiarizationInFlight(new Error(message));
  };

  #failAllDiarizationInFlight(error: unknown): void {
    for (const fail of [...this.#diarizationInFlight]) fail(error);
    this.#diarizationInFlight.clear();
  }

  /**
   * Stops the abandoned work after a stall by terminating the wedged worker
   * and dropping BOTH cached handles, so the next `diarizer()` call builds a
   * fresh worker instead of reusing one that just failed to answer. The
   * Comlink call itself is not cancellable — the worker keeps computing —
   * so without this, every retry after one stall would re-enter the same
   * wedged worker and fail identically.
   *
   * Also clears `#diarizationBusy` here, deliberately: that flag exists so
   * two inferences never run against one live ORT session, and `terminate()`
   * ends the worker's execution context outright, so there is no session
   * left to collide with — leaving the flag set would mean one stall
   * refuses speaker detection for the rest of the page's life, since the
   * abandoned promise never settles to clear it.
   *
   * Any OTHER step still parked in `#diarizationInFlight` (belt-and-
   * suspenders — today's callers run only one at a time) is failed
   * immediately too, the same as a worker crash.
   */
  #recreateDiarizationWorker(): void {
    const worker = this.#diarizationWorker;
    if (worker) {
      worker.removeEventListener("error", this.#onDiarizationError);
      worker.terminate();
    }
    this.#diarizationWorker = null;
    this.#diarizer = null;
    // The session the flag was protecting no longer exists — see the doc
    // comment above for why leaving it set would be the worse bug.
    this.#diarizationBusy = false;
    // Localised for the same reason as `beginRangedDiarization`'s refusal
    // above: this rejection can be the one the screen shows.
    this.#failAllDiarizationInFlight(new Error(t("annotation.workerRecreated")));
  }

  /**
   * Races one diarization step against `watchdogMs` and against a worker
   * crash (R20: "no phase waits forever"). The underlying call is not
   * cancellable — losing the race means the caller stops waiting, not that
   * the worker stops working, which is the honest trade: a message beats an
   * animation that never ends. `watchdogMs` is per-call (not a single
   * instance field) so `finishDiarization` can run against its own, larger
   * budget — see `DIARIZATION_FINISH_WATCHDOG_MS`'s doc comment.
   *
   * On a timeout, ALSO tears the worker down (`#recreateDiarizationWorker`)
   * so the abandoned call's worker is never reused — see that method's doc
   * comment for why `#diarizationBusy` is deliberately left for the
   * underlying `call` to clear on its own rather than force-cleared here.
   */
  #watchDiarization<T>(call: Promise<T>, watchdogMs: number): Promise<T> {
    this.#diarizationBusy = true;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        settle(() => reject(new Error(t("annotation.stalled"))));
        this.#recreateDiarizationWorker();
      }, watchdogMs);
      const fail = (error: unknown) => {
        this.#diarizationBusy = false;
        settle(() => reject(error));
      };
      const settle = (finish: () => void) => {
        clearTimeout(timer);
        this.#diarizationInFlight.delete(fail);
        finish();
      };
      this.#diarizationInFlight.add(fail);
      call.then((value) => {
        this.#diarizationBusy = false;
        settle(() => resolve(value));
      }, fail);
    });
  }

  // ───────────────────────────────── Teardown ──────────────────────────────

  /** Terminates both worker lifecycles. The diarization worker is only terminated if `diarizer()` ever created it. NOT wired to a React effect cleanup — see the class comment. */
  dispose(): void {
    clearTimeout(this.#stallTimer); // no leaked watchdog if disposed mid-load
    this.#stallTimer = undefined;
    this.#transcriptionWorker.removeEventListener("message", this.#onMessage);
    this.#transcriptionWorker.removeEventListener("error", this.#onError);
    this.#transcriptionWorker.terminate();
    this.#diarizationWorker?.removeEventListener("error", this.#onDiarizationError);
    this.#diarizationWorker?.terminate();
    this.#diarizationWorker = null;
    this.#diarizer = null;
    // A disposed engine must not leave a caller waiting on a worker that is
    // gone — fail every in-flight step with a localized message. Deliberately
    // NOT routed through #onDiarizationError: that path reads event.message,
    // which is undefined for a plain Event, and would reject every caller
    // with the generic untranslated fallback.
    this.#failAllDiarizationInFlight(new Error(t("annotation.workerRecreated")));
  }
}
