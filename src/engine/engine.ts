/**
 * U7 (plan 005, "Architektur-Review; ADR-0001-Fortführung, Engine/View-Split")
 * — the model stack (CONTEXT.md **Engine** = Whisper transcription +
 * pyannote/WeSpeaker diarization) behind one deep module. Before this unit
 * the stack was **two worker refs** (`workerApiRef`,
 * `diarWorkerRef`/`diarWorkerApiRef`) plus **four scattered readiness
 * booleans** (`modelReady`, `modelLoadStartedRef`, `modelLoadFailed`,
 * `loadProgress`) smeared across `App.tsx`, with the *absent→downloading→
 * ready→failed* transitions open-coded in `beginModelLoad`'s
 * `setDeviceState((prev) => …)` guards. `Engine` pulls all of it behind one
 * seam, constructed once per mount (`App`'s `engineRef`, symmetric with
 * `coordinatorRef`/`liveCaptureRef`).
 *
 * Not to be confused with the per-model `WhisperEngine`/`DiarizationEngine`
 * (`src/worker/model/`, `src/diarization/`) — this `Engine` is the
 * main-thread HOST over the two model workers.
 *
 * **Scope.** Engine owns BOTH worker lifecycles (creation + teardown, one
 * place): the transcription worker is created EAGERLY (in the constructor —
 * mirrors the old mount effect's "worker wired, nothing fetched until the
 * click" posture) so `load()` can drive `initialize()` immediately; the
 * diarization worker is created LAZILY, on the first `diarizer()` call (no
 * GPU contention with the live Whisper worker, its ~30 MB model set
 * shouldn't load until actually needed — KTD15). Engine owns the
 * transcription readiness FSM + live control (`startLive`/`feedAudio`/
 * `stopLive`) + `transcribeFile` + the `final` segment stream, and exposes
 * a lazy, Comlink-adapted `diarizer()` handle. The diarization RUN
 * orchestration (decode/align/generation-guard) stays with the caller
 * (`runDiarization`, driven from `App.tsx`'s `runAnnotation`) — Engine only
 * hides the worker plumbing.
 *
 * **Readiness = source of truth (`useSyncExternalStore`).** Same
 * `subscribe`/`getSnapshot` shape as `TranscriptStore` (`src/ui/
 * transcriptStore.ts`) — an established pattern, no new infrastructure.
 * `App` reads via `useSyncExternalStore` and PROJECTS the idle/downloading/
 * error slice of its own `deviceState` from the snapshot (ADR-0001, "App
 * projiziert Zustand") rather than Engine owning any UI state itself.
 * `load()`'s idempotency latch lives INSIDE (a second call while
 * `downloading`/`ready` is a no-op — no second `initialize`); retry from
 * `failed` re-enters `downloading`.
 *
 * **Segment stream.** `onSegment(cb)` hides the raw `postMessage` channel +
 * its Comlink-coexistence subtlety (see `transcription.worker.ts`'s header)
 * behind a plain subscribe/unsubscribe pair. Engine stays PERSISTENCE-
 * IGNORANT — `App` wires the two sinks (`transcriptStore.append` +
 * `coordinator.handleFinal`) itself.
 *
 * **Stop-ordering invariant (unchanged).** `stopLive()` resolves only AFTER
 * the worker's trailing `final` block has been dispatched through
 * `onSegment` — it falls out of `stopLive` awaiting `stop()` on the SAME
 * worker whose raw `message` listener fires synchronously first (see
 * `transcription.worker.ts`'s `stop()` doc comment for exactly why). This is
 * what lets `App`'s `stopRecording` count on the last block having already
 * reached `coordinator.handleFinal` before it then calls `coordinator.stop()`.
 *
 * **Testability.** Engine creates workers via `new Worker(new URL(...),
 * {type:'module'})`, which doesn't run under Vitest — `EngineDeps` injects
 * both the worker factory and the Comlink-wrap step (mirrors
 * `RecordingCoordinator`/`LiveCapture`'s injectable-deps + private `#field`
 * discipline), with real defaults doing the actual `new Worker` +
 * `Comlink.wrap` + `addEventListener('message', …)`. `WorkerLike` is the
 * narrow structural slice of `Worker` Engine itself calls (not the ambient
 * DOM type) — a real `Worker` satisfies it for free; tests supply a fake
 * that can also DRIVE the raw message channel (call the captured listener
 * directly) to exercise `onSegment`/the stop-ordering invariant.
 */
import * as Comlink from 'comlink';
import type { WorkerApi, TranscriptMessage } from '../worker/transcription.worker';
import type { TranscriptSegment } from '../worker/model/transcriptionEngine';
import type { DiarizationWorkerApi } from '../diarization/diarization.worker';
import { t } from '../i18n';

export type EngineStatus = 'absent' | 'downloading' | 'ready' | 'failed';

/**
 * Stall-watchdog budget for `load()` (security audit gap 1): reset on every
 * `initialize` progress tick; only fires if this many ms pass with ZERO
 * ticks and no resolution/rejection at all — a GPU-driver deadlock that
 * hangs without ever crashing the worker (the `'error'` listener in the
 * constructor only catches a worker that dies outright, not one that's
 * merely stuck). Deliberately generous and NOT a download timeout: the
 * one-time 2.5 GB model fetch is allowed to run as long as it keeps ticking,
 * and after it completes, GPU shader/kernel compilation can legitimately run
 * a good while with no ticks at all.
 */
const STALL_WATCHDOG_MS = 180_000;

/**
 * How long ONE ranged diarization step (segment + embed a range, or the final
 * clustering) may go without answering before it is called stuck (plan 011,
 * U11 step 4 / R20). The diarization worker had neither an error listener nor a
 * watchdog, so a crash or a GPU-driver deadlock left the speaker step spinning
 * its dots indefinitely — which, over a three-hour run, is indistinguishable
 * from "still working".
 *
 * **This value is provisional and deliberately generous.** A watchdog that
 * fires during healthy work is worse than none, and the honest per-range figure
 * comes from the owner's 4 h measurement, which has not happened yet. At the
 * measured ~8 min of speaker work per recorded hour, a 600 s range's segment +
 * embed step is a couple of minutes; 15 minutes leaves a large multiple of that
 * as headroom. Narrow it once the measurement exists — do not widen it to
 * silence a real stall.
 */
const DIARIZATION_STEP_WATCHDOG_MS = 900_000;

/**
 * How long the FINAL whole-recording clustering step (`finishDiarization`,
 * KTD6) may go without answering before it is called stuck. Split out from
 * `DIARIZATION_STEP_WATCHDOG_MS` after a code review on the watchdog above
 * (plan 011, U11 follow-up): that budget's doc comment reasons only about ONE
 * per-range segment+embed step, but `#watchDiarization` was wrapping
 * `finishDiarization` in the SAME budget, and clustering is not "one step" —
 * it is O(segments²) or worse over the WHOLE recording's segments at once. A
 * container measurement at 4000 segments put clustering alone at ~25 s, and
 * the shape of the algorithm means that number grows roughly cubically with
 * segment count, not linearly — a long meeting can plausibly need far more
 * than one per-range step ever does. Reusing the per-range budget for it was
 * never obviously right; it happened to still be generous enough not to have
 * fired yet, not because anyone had reasoned it through for this shape of
 * work.
 *
 * **This value is provisional and deliberately generous, same posture as
 * `DIARIZATION_STEP_WATCHDOG_MS`.** A watchdog that fires during healthy work
 * is worse than none, and the honest figure — for clustering specifically,
 * at the owner's real recording lengths and segment counts — comes from the
 * owner's 4 h device measurement, which has not happened yet. Until then this
 * is set well above the one measured data point (25 s at 4000 segments) to
 * leave room for the cubic growth at longer recordings. Narrow it once the
 * measurement exists — do not widen it to silence a real stall.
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
 * The lazily-created, Comlink-adapted diarization handle — the exact shape
 * `App.tsx`'s `runAnnotation` used to build inline around the raw
 * `DiarizationWorkerApi` remote (`initialize` plus the ranged trio, with the
 * transfer/proxy already applied). Returned by `diarizer()`.
 */
export type Diarizer = Pick<
  DiarizationWorkerApi,
  'initialize' | 'beginRangedDiarization' | 'segmentAndEmbedRange' | 'finishDiarization'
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
  /** Reports whether the browser has WebGPU at all (security audit gap 2) — checked at the very top of `load()`, before the worker is even asked to `initialize()`. Defaults to reading `navigator.gpu`, guarded behind `typeof navigator` since Engine's own test suite runs under `environment: 'node'` (no DOM globals). */
  hasWebGpu?: () => boolean;
  /** How long one diarization step may go unanswered before it is called stuck; defaults to `DIARIZATION_STEP_WATCHDOG_MS`. Injected so a test need not wait fifteen minutes. */
  diarizationWatchdogMs?: number;
  /** How long the whole-recording `finishDiarization` clustering step may go unanswered before it is called stuck; defaults to `DIARIZATION_FINISH_WATCHDOG_MS`. Separate from `diarizationWatchdogMs` — see that constant's doc comment for why clustering needs its own, larger budget. Injected so a test need not wait thirty minutes. */
  diarizationFinishWatchdogMs?: number;
}

function defaultCreateTranscriptionWorker(): WorkerLike {
  return new Worker(new URL('../worker/transcription.worker.ts', import.meta.url), { type: 'module' });
}

function defaultWrapTranscriptionApi(worker: WorkerLike): Comlink.Remote<WorkerApi> {
  return Comlink.wrap<WorkerApi>(worker as unknown as Comlink.Endpoint);
}

function defaultCreateDiarizationWorker(): WorkerLike {
  return new Worker(new URL('../diarization/diarization.worker.ts', import.meta.url), { type: 'module' });
}

function defaultWrapDiarizationApi(worker: WorkerLike): Comlink.Remote<DiarizationWorkerApi> {
  return Comlink.wrap<DiarizationWorkerApi>(worker as unknown as Comlink.Endpoint);
}

/** `navigator.gpu` isn't in the ambient DOM lib (no `@webgpu/types` dependency) — narrow cast. The `typeof navigator` guard is load-bearing: Engine's tests run under `environment: 'node'` (vitest.config.ts), where `navigator` isn't declared at all. */
function defaultHasWebGpu(): boolean {
  return typeof navigator !== 'undefined' && Boolean((navigator as Navigator & { gpu?: unknown }).gpu);
}

/**
 * Main-thread host over the two model workers — see the file header for the
 * full design. One instance is constructed on `App`'s first render
 * (`engineRef`) and reused across recordings/imports/annotations for the
 * whole component lifetime; both workers die with the page. `dispose()` is
 * the explicit teardown for owners OUTSIDE a component (tests) — App
 * deliberately does NOT call it from an effect cleanup (see `App.tsx`'s
 * `onSegment` effect and the "model load stuck at 0 %" hang it fixes).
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
   * Tracks the WORKER, not the caller (P1 follow-up to R20's watchdog — code
   * review on plan 011, U11). `true` from the moment a watched diarization
   * call is handed to the worker until the UNDERLYING Comlink promise
   * actually settles — deliberately NOT until `#watchDiarization`'s watchdog
   * gives up and rejects. The bug this closes: `App.tsx`'s `runAnnotation`
   * clears its own `annotationInFlightRef` in a `finally`, so the moment the
   * watchdog rejected, the UI considered itself free to retry — and a retry
   * called `beginRangedDiarization` again on the SAME worker while the FIRST
   * call was, as far as the worker knows, still running. Two ranged-diarizer
   * passes sharing one ORT session is exactly the kind of concurrent-access
   * bug `annotationInFlightRef`'s own comment ("no concurrent passes on one
   * ORT session") exists to prevent — the watchdog had quietly reopened it.
   * `beginRangedDiarization` below is the enforcement point: it is the one
   * call that starts a NEW run (`App.tsx` never calls it mid-run), so gating
   * only it is enough to stop a second run from starting on a worker still
   * busy with an abandoned first one.
   *
   * Only `#watchDiarization`'s own `call.then`/`call.catch` handlers clear
   * this (both branches), plus `#onDiarizationError`'s crash-triggered
   * `fail()` (a crash is just as definitive a "no more answers coming"
   * signal as a real settlement). The watchdog's timeout branch calls
   * `settle()` DIRECTLY, bypassing `fail()`, specifically so it does NOT
   * clear this flag — seeing `#watchDiarization`'s doc comment for why that
   * asymmetry is deliberate, not an oversight.
   */
  #diarizationBusy = false;

  #status: EngineStatus = 'absent';
  #progress = 0;
  #error: string | null = null;
  #snapshot: EngineSnapshot = { status: 'absent', progress: 0, error: null };
  readonly #listeners = new Set<Listener>();
  readonly #segmentListeners = new Set<(message: TranscriptMessage) => void>();

  // Stall-watchdog state for the CURRENT `load()` call (security audit gap
  // 1). Instance-level (not a `load()`-local closure) so `#onError` — a
  // worker crash can land at any time, including mid-load — can reach in and
  // tear both down: a dead worker's `initialize()` promise never settles, so
  // without this a crash mid-load would leave the stall timer armed for
  // `STALL_WATCHDOG_MS` past the crash (a leaked timer) and, if the timer
  // later fired, silently overwrite the crash's `failed` status. `#loadSettled`
  // starts `true` (no load in flight); `load()` flips it `false` for the
  // duration of one `initialize()` round-trip.
  #loadSettled = true;
  #stallTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(deps: EngineDeps = {}) {
    this.#createDiarizationWorker = deps.createDiarizationWorker ?? defaultCreateDiarizationWorker;
    this.#wrapDiarizationApi = deps.wrapDiarizationApi ?? defaultWrapDiarizationApi;
    this.#hasWebGpu = deps.hasWebGpu ?? defaultHasWebGpu;
    this.#diarizationWatchdogMs = deps.diarizationWatchdogMs ?? DIARIZATION_STEP_WATCHDOG_MS;
    this.#diarizationFinishWatchdogMs = deps.diarizationFinishWatchdogMs ?? DIARIZATION_FINISH_WATCHDOG_MS;

    const createTranscriptionWorker = deps.createTranscriptionWorker ?? defaultCreateTranscriptionWorker;
    const wrapTranscriptionApi = deps.wrapTranscriptionApi ?? defaultWrapTranscriptionApi;

    this.#transcriptionWorker = createTranscriptionWorker();
    this.#transcriptionApi = wrapTranscriptionApi(this.#transcriptionWorker);

    // The raw `final` block stream (see `transcription.worker.ts`'s header on
    // why this safely coexists with Comlink on the same worker endpoint).
    // Attached once, here, so it's live before the first `load()`/`start()`.
    this.#onMessage = (event) => {
      const message = (event as MessageEvent<TranscriptMessage>).data;
      if (!message || message.type !== 'final') return;
      for (const listener of this.#segmentListeners) listener(message);
    };
    this.#transcriptionWorker.addEventListener('message', this.#onMessage);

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
        status: 'failed',
        error: detail ? t('engine.workerCrashedDetail', { detail }) : t('engine.workerCrashed'),
      });
    };
    this.#transcriptionWorker.addEventListener('error', this.#onError);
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
    if ('error' in patch) this.#error = patch.error ?? null;
    this.#snapshot = { status: this.#status, progress: this.#progress, error: this.#error };
    for (const listener of this.#listeners) listener();
  }

  /** (Re)arms the stall watchdog: clears any previous timer and starts a fresh `STALL_WATCHDOG_MS` countdown. Called once when `load()` starts and again on every progress tick. */
  #armStallTimer(): void {
    clearTimeout(this.#stallTimer);
    this.#stallTimer = setTimeout(() => {
      this.#finishLoad({
        status: 'failed',
        error: t('engine.modelStalled'),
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
   * `ready` — no second `initialize()` fires. Fire-and-forget (mirrors the
   * old `beginModelLoad`); callers observe progress via `subscribe`/
   * `getSnapshot`, not this call's return.
   *
   * Two upfront/ongoing guards (security audit):
   * - **WebGPU precheck** (gap 2): checked before the worker is asked to do
   *   anything — a browser with no WebGPU at all would otherwise fail deep
   *   inside the pipeline build, after wasting the user's time (and possibly
   *   bandwidth) on a download that could never succeed.
   * - **Stall watchdog** (gap 1): see `STALL_WATCHDOG_MS`'s doc comment.
   */
  load(): void {
    if (this.#status === 'downloading' || this.#status === 'ready') return;
    if (!this.#hasWebGpu()) {
      this.#publish({
        status: 'failed',
        error: t('engine.webgpuUnsupported'),
      });
      return;
    }
    this.#loadSettled = false;
    this.#publish({ status: 'downloading', progress: 0, error: null });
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
        this.#finishLoad({ status: 'ready' });
        this.#prefetchDiarizationModels();
      })
      .catch((error: unknown) => {
        if (this.#loadSettled) return;
        this.#finishLoad({ status: 'failed', error: error instanceof Error ? error.message : String(error) });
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

  /** Begins a new live pseudo-live block session. No-op if one is already running (mirrors `WorkerApi.start`). `language`: Whisper code (`'auto'` is a legacy sentinel that ends up as English — see `TranscribeOptions.language`). */
  startLive(language?: string): void {
    void this.#transcriptionApi.start(language);
  }

  /**
   * Feeds one windowed chunk of 16 kHz mono PCM audio into the active live
   * session; hides the `Comlink.transfer`. A bound instance field (stable
   * identity, like `LiveCapture#getLevel`) so `liveCapture.start({ onPcm:
   * engine.feedAudio })` never needs a fresh closure per render.
   */
  feedAudio = (chunk: Float32Array): void => {
    void this.#transcriptionApi.feedAudio(Comlink.transfer(chunk, [chunk.buffer]));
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
   * ready, so "after the one-time download the app needs no network" holds for
   * the WHOLE app — not just transcription.
   *
   * The hole this closes: the diarization models used to load on the FIRST
   * "detect speakers" press. Someone who did the airplane-mode proof —
   * download, go offline, record, transcribe — and only then asked for
   * speakers got a raw network error, with no way to guess that the fix is
   * "go online once". The promise had an asterisk nobody had written down.
   * 40 MB on top of ~1.5 GB is 2.7 %: cheaper than the asterisk.
   *
   * **Deliberately does not gate readiness.** It fires AFTER `#finishLoad`
   * publishes `ready`, and a failure is swallowed with an info log. An
   * optional feature must never keep the app from starting, and it must never
   * turn an HF hiccup into a dead app (SD-3). The lazy path in
   * `diarizationRun.ts` stays exactly as it was and remains the fallback: if
   * this prefetch failed, the first "detect speakers" run downloads as before.
   *
   * Accepted trade-off: if the user starts recording within the few seconds
   * this takes, the download and the ORT session build share CPU with live
   * transcription. Whisper runs on the GPU and its live driver answers
   * pressure by lowering the block rate rather than dropping audio, so the
   * worst case is a slightly late first block — against a guarantee that
   * holds every time. Building the session here also makes the first real
   * diarization run start faster.
   */
  #prefetchDiarizationModels(): void {
    if (this.#diarizationPrefetched) return;
    this.#diarizationPrefetched = true;

    // No progress reporting: the UI already says `ready`, and a second bar
    // there would suggest the app is not usable yet, which it is.
    this.diarizer()
      .initialize(() => {})
      .catch((error: unknown) => {
        console.info(
          '[engine] diarization model prefetch failed — the app stays usable, but ' +
            'speaker detection now needs the network on its first run (offline it ' +
            'will report SD-3 instead):',
          error,
        );
      });
  }

  // ───────────────────────────── Diarization (lazy) ────────────────────────

  /**
   * The lazily-created, Comlink-adapted diarization handle — replaces
   * `getDiarWorkerApi` + the inline adapter `runAnnotation` used to build
   * around it. Creates the diarization worker on the FIRST call (never
   * during recording — KTD15, no GPU contention with the live Whisper
   * worker); every later call returns the same handle. The diarization RUN
   * orchestration (decode/align/generation-guard) stays with the caller.
   *
   * No stall watchdog here (security audit gap 1 asked us to consider it
   * "if trivial"): unlike transcription's `load()`, Engine doesn't own a
   * readiness FSM for diarization at all — `initialize()` is just handed
   * back to the caller (`diarizationRun.ts`), which awaits it directly. Engine
   * never sees that promise settle, so it has no hook to arm/clear a timer
   * around it without inventing new diarization-status plumbing — not a
   * few-line addition, so left out (YAGNI).
   */
  diarizer(): Diarizer {
    if (!this.#diarizer) {
      const worker = this.#createDiarizationWorker();
      this.#diarizationWorker = worker;
      // A worker that dies outright used to be silent here: no `'error'`
      // listener existed, so the pending Comlink promise simply never settled
      // and the speaker step span forever (R20). The rejection below is what
      // turns that into a message.
      worker.addEventListener('error', this.#onDiarizationError);
      const remote = this.#wrapDiarizationApi(worker);
      this.#diarizer = {
        initialize: (onProgress) =>
          this.#watchDiarization(remote.initialize(Comlink.proxy(onProgress)), this.#diarizationWatchdogMs),
        // The one call that starts a NEW run (`App.tsx`'s `runAnnotation`/
        // `processAudioBlob` only ever call this to BEGIN a pass, never
        // mid-run) — see `#diarizationBusy`'s doc comment for why gating just
        // this call is enough to stop a retry from starting a second run on a
        // worker still busy with an abandoned first one.
        beginRangedDiarization: (options) => {
          if (this.#diarizationBusy) {
            // Localised, like `annotation.stalled` below: `App.tsx` puts a
            // failed speaker pass's message straight on screen through
            // `annotationError`, so an English sentence here reaches a German
            // (or French, or Italian…) user unfiltered.
            return Promise.reject(new Error(t('annotation.workerBusy')));
          }
          return this.#watchDiarization(remote.beginRangedDiarization(options), this.#diarizationWatchdogMs);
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
          this.#watchDiarization(remote.finishDiarization(token, options), this.#diarizationFinishWatchdogMs),
      };
    }
    return this.#diarizer;
  }

  /** Rejects every in-flight diarization step when the worker dies, instead of leaving them pending forever. Shared with `#recreateDiarizationWorker`'s deliberate teardown after a stall — both are "this worker will never answer again" events. */
  readonly #onDiarizationError = (event: MessageEvent | Event): void => {
    const message = (event as unknown as { message?: string }).message ?? 'diarization worker crashed';
    this.#failAllDiarizationInFlight(new Error(message));
  };

  #failAllDiarizationInFlight(error: unknown): void {
    for (const fail of [...this.#diarizationInFlight]) fail(error);
    this.#diarizationInFlight.clear();
  }

  /**
   * Stops the abandoned work after a stall (P1 follow-up to R20, plan 011
   * U11 code review) by terminating the wedged worker outright and dropping
   * BOTH cached handles, so the next `diarizer()` call builds a brand-new
   * worker instead of reusing the one that just failed to answer within
   * `#diarizationWatchdogMs`/`#diarizationFinishWatchdogMs`. Racing the call
   * against a timer (the original R20 fix) only ever stopped the CALLER from
   * waiting — the Comlink call itself is not cancellable, so the worker kept
   * computing, and `diarizer()`'s "construct once, reuse for the Engine's
   * whole lifetime" caching (by design, for the ordinary case) meant every
   * retry after ONE stall re-entered the exact same wedged worker and was
   * doomed to fail identically. This is what actually stops that: a fresh
   * worker for whatever tries next.
   *
   * **This is also where `#diarizationBusy` is cleared, and that is
   * deliberate.** The flag exists for exactly one reason: never run two
   * inferences against one live ORT session. `terminate()` ends the worker's
   * execution context outright, so once it has run there is no second session
   * left to collide with — killing the worker is precisely what makes a retry
   * safe again, and it is why this method exists at all.
   *
   * A first version kept the flag set here, reasoning that `terminate()` sends
   * no closing message so nothing can *prove* the in-flight GPU/WASM work
   * stopped. That is right about the proof and wrong about the consequence:
   * the abandoned Comlink promise can then never settle, so nothing would ever
   * clear the flag, and ONE stall would refuse speaker detection for the rest
   * of the page's life. Trading "a retry against a wedged worker" for "no
   * retry at all, ever" is not a safety improvement — it is the same defect
   * wearing a politer message.
   *
   * Any OTHER step still parked in `#diarizationInFlight` at this point
   * (concurrent watched calls — today's callers only ever run one at a time,
   * so this is belt-and-suspenders, not a reachable path) IS failed
   * immediately via `#failAllDiarizationInFlight`, the same as a worker
   * crash: unlike the timed-out call, those have no timer/promise of their
   * own reasoning about this specific worker's death, so there is nothing to
   * wait on — the worker dying now is already all the information they will
   * ever get.
   */
  #recreateDiarizationWorker(): void {
    const worker = this.#diarizationWorker;
    if (worker) {
      worker.removeEventListener('error', this.#onDiarizationError);
      worker.terminate();
    }
    this.#diarizationWorker = null;
    this.#diarizer = null;
    // The session the flag was protecting no longer exists — see the doc
    // comment above for why leaving it set would be the worse bug.
    this.#diarizationBusy = false;
    // Localised for the same reason as `beginRangedDiarization`'s refusal
    // above: this rejection can be the one the screen shows.
    this.#failAllDiarizationInFlight(new Error(t('annotation.workerRecreated')));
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
        settle(() => reject(new Error(t('annotation.stalled'))));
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
    this.#transcriptionWorker.removeEventListener('message', this.#onMessage);
    this.#transcriptionWorker.removeEventListener('error', this.#onError);
    this.#transcriptionWorker.terminate();
    this.#diarizationWorker?.removeEventListener('error', this.#onDiarizationError);
    this.#diarizationWorker?.terminate();
    this.#diarizationWorker = null;
    this.#diarizer = null;
    // A disposed engine must not leave a caller waiting on a worker that is
    // gone — the same reason the crash listener exists.
    this.#onDiarizationError(new Event('error'));
  }
}
