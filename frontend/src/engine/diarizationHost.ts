/**
 * The main-thread host over the lazily-created diarization worker: create,
 * replace after a stall, reject in-flight steps, prefetch, dispose. Driven by
 * `Engine`, which owns the transcription side.
 */
import * as Comlink from "comlink";
import type { DiagnosticsJournal } from "../diagnostics/journal";
import type { DiarizationWorkerApi } from "../diarization/diarizationWorkerApi";
import { isDiagnosticMessage } from "../worker/model/diagnosticMessage";
import type { WorkerLike } from "./workerLike";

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

/**
 * The lazily-created, Comlink-adapted diarization handle around the raw
 * `DiarizationWorkerApi` remote (`initialize` plus the ranged trio, with the
 * transfer/proxy already applied). Returned by `diarizer()`.
 */
export type Diarizer = Pick<
  DiarizationWorkerApi,
  "initialize" | "beginRangedDiarization" | "segmentAndEmbedRange" | "finishDiarization"
>;

/** The localised rejection texts, resolved at the moment of rejection (the locale may change at runtime). Injected because `engine.ts` is the one file in `src/engine` allowed to import i18n (`trust/i18nBoundary.test.ts`). */
export interface DiarizationMessages {
  readonly busy: () => string;
  readonly stalled: () => string;
  readonly workerRecreated: () => string;
}

export interface DiarizationHostDeps {
  messages: DiarizationMessages;
  createWorker?: () => WorkerLike;
  wrapApi?: (worker: WorkerLike) => Comlink.Remote<DiarizationWorkerApi>;
  watchdogMs?: number;
  finishWatchdogMs?: number;
  journal?: DiagnosticsJournal;
}

/** The message of an `Error`, else the stringified value; shared with `engine.ts`. */
export function reasonMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

function defaultCreateWorker(): WorkerLike {
  return new Worker(new URL("../diarization/diarization.worker.ts", import.meta.url), {
    type: "module",
  });
}

function defaultWrapApi(worker: WorkerLike): Comlink.Remote<DiarizationWorkerApi> {
  return Comlink.wrap<DiarizationWorkerApi>(worker as unknown as Comlink.Endpoint);
}

export class DiarizationHost {
  readonly #createWorker: () => WorkerLike;
  readonly #wrapApi: (worker: WorkerLike) => Comlink.Remote<DiarizationWorkerApi>;
  readonly #watchdogMs: number;
  readonly #finishWatchdogMs: number;
  readonly #journal: DiagnosticsJournal | undefined;
  readonly #messages: DiarizationMessages;

  #worker: WorkerLike | null = null;
  /** Latches `prefetch` to one attempt per host, so a retried `load()` after a failure doesn't stack downloads. */
  #prefetched = false;
  #diarizer: Diarizer | null = null;
  /** Reject-callbacks for the diarization steps currently awaiting the worker — see `#onError`. */
  readonly #inFlight = new Set<(error: unknown) => void>();
  /**
   * Tracks the WORKER, not the caller: `true` from the moment a watched
   * diarization call is handed to the worker until the UNDERLYING Comlink
   * promise actually settles — deliberately NOT until `#watch`'s watchdog
   * gives up and rejects, or a caller retry could start a second run on a
   * worker still busy with an abandoned first one (two ranged-diarizer
   * passes cannot share one ORT session). `beginRangedDiarization` is the
   * sole enforcement point since it is the only call that starts a new run.
   * Cleared by `#watch`'s own settle handlers, by `#onError`'s `fail()`, and
   * by the watchdog's timeout branch via `#recreateWorker`.
   */
  #busy = false;

  constructor(deps: DiarizationHostDeps) {
    this.#messages = deps.messages;
    this.#createWorker = deps.createWorker ?? defaultCreateWorker;
    this.#wrapApi = deps.wrapApi ?? defaultWrapApi;
    this.#watchdogMs = deps.watchdogMs ?? DIARIZATION_STEP_WATCHDOG_MS;
    this.#finishWatchdogMs = deps.finishWatchdogMs ?? DIARIZATION_FINISH_WATCHDOG_MS;
    this.#journal = deps.journal;
  }

  /**
   * Pulls the ~40 MB diarization model set down as soon as transcription is
   * ready, so the Offline Promise holds for the WHOLE app, not just
   * transcription — without this, the first "detect speakers" press after
   * going offline would hit a raw network error.
   *
   * The prefetch deliberately does not gate readiness: `Engine.load()` fires it
   * only after the load has published `ready`.
   *
   * A failure is swallowed with a journal entry (SD-3 — an optional feature
   * must never keep the app from starting). The lazy path in
   * `diarizationRun.ts` remains the fallback if this prefetch fails.
   */
  prefetch(): void {
    if (this.#prefetched) return;
    this.#prefetched = true;

    // No progress reporting: the UI already says `ready`, and a second bar
    // there would suggest the app is not usable yet, which it is.
    this.handle()
      .initialize(() => {})
      .catch((error: unknown) => {
        // The app stays usable; speaker detection then needs the network on
        // its first run (offline it reports SD-3 instead).
        this.#journal?.append("MODEL_PREFETCH_FAILED", reasonMessage(error));
      });
  }

  /**
   * The lazily-created, Comlink-adapted diarization handle. Creates the
   * diarization worker on the FIRST call (never during recording — KTD15,
   * no GPU contention with the live Whisper worker); every later call
   * returns the same handle. The diarization RUN orchestration
   * (decode/align/generation-guard) stays with the caller.
   *
   * No stall watchdog on `initialize()` readiness: the host doesn't own a
   * readiness FSM for diarization — `initialize()` is handed back to the
   * caller (`diarizationRun.ts`), which awaits it directly.
   */
  handle(): Diarizer {
    if (!this.#diarizer) {
      const worker = this.#createWorker();
      this.#worker = worker;
      // Without an `'error'` listener a worker that dies outright is silent:
      // the pending Comlink promise never settles and the speaker step spins
      // forever (R20). The rejection below turns that into a message.
      worker.addEventListener("error", this.#onError);
      worker.addEventListener("message", this.#onMessage);
      const remote = this.#wrapApi(worker);
      this.#diarizer = {
        initialize: (onProgress) =>
          this.#watch(remote.initialize(Comlink.proxy(onProgress)), this.#watchdogMs),
        // The one call that starts a NEW run (`App.tsx`'s `runAnnotation`/
        // `processAudioBlob` only ever call this to BEGIN a pass, never
        // mid-run) — see `#busy`'s doc comment for why gating just this call
        // is enough to stop a retry from starting a second run on a worker
        // still busy with an abandoned first one.
        beginRangedDiarization: (options) => {
          if (this.#busy) {
            // Localised, like `annotation.stalled` below: a failed speaker
            // pass's message goes straight on screen (`annotationProblem` →
            // `StoppedScreen`), so an English sentence here would reach a
            // German (or French, or Italian…) user unfiltered.
            return Promise.reject(new Error(this.#messages.busy()));
          }
          return this.#watch(remote.beginRangedDiarization(options), this.#watchdogMs);
        },
        // Transfers, like every other PCM hand-off here: the worker owns the
        // buffer from this point. A caller that also needs the range must hand
        // this one a COPY — see `postHocRun`.
        segmentAndEmbedRange: (token, pcm, rangeStartMs) =>
          this.#watch(
            remote.segmentAndEmbedRange(token, Comlink.transfer(pcm, [pcm.buffer]), rangeStartMs),
            this.#watchdogMs,
          ),
        // Its own, larger budget (`DIARIZATION_FINISH_WATCHDOG_MS`) — see that
        // constant's doc comment for why the per-range budget above is not
        // obviously right for a whole-recording clustering pass.
        finishDiarization: (token, options) =>
          this.#watch(remote.finishDiarization(token, options), this.#finishWatchdogMs),
      };
    }
    return this.#diarizer;
  }

  /** Rejects every in-flight diarization step when the worker dies, instead of leaving them pending forever. Shared with `#recreateWorker`'s deliberate teardown after a stall — both are "this worker will never answer again" events. */
  readonly #onError = (event: MessageEvent | Event): void => {
    const message =
      (event as unknown as { message?: string }).message ?? "diarization worker crashed";
    this.#failAllInFlight(new Error(message));
  };

  /** A diagnostic posted beside Comlink on the raw channel; anything else is Comlink's and ignored. */
  readonly #onMessage = (event: MessageEvent | Event): void => {
    const data = (event as MessageEvent<unknown>).data;
    if (isDiagnosticMessage(data)) this.#journal?.append(data.code, data.detail);
  };

  #failAllInFlight(error: unknown): void {
    for (const fail of [...this.#inFlight]) fail(error);
    this.#inFlight.clear();
  }

  /**
   * Stops the abandoned work after a stall by terminating the wedged worker
   * and dropping BOTH cached handles, so the next `handle()` call builds a
   * fresh worker instead of reusing one that just failed to answer. The
   * Comlink call itself is not cancellable — the worker keeps computing —
   * so without this, every retry after one stall would re-enter the same
   * wedged worker and fail identically.
   *
   * Also clears `#busy` here, deliberately: that flag exists so two
   * inferences never run against one live ORT session, and `terminate()`
   * ends the worker's execution context outright, so there is no session
   * left to collide with — leaving the flag set would mean one stall
   * refuses speaker detection for the rest of the page's life, since the
   * abandoned promise never settles to clear it.
   *
   * Any OTHER step still parked in `#inFlight` (belt-and-suspenders —
   * today's callers run only one at a time) is failed immediately too, the
   * same as a worker crash.
   */
  #recreateWorker(): void {
    const worker = this.#worker;
    if (worker) {
      worker.removeEventListener("error", this.#onError);
      worker.removeEventListener("message", this.#onMessage);
      worker.terminate();
    }
    this.#worker = null;
    this.#diarizer = null;
    // The session the flag was protecting no longer exists — see the doc
    // comment above for why leaving it set would be the worse bug.
    this.#busy = false;
    // Localised for the same reason as `beginRangedDiarization`'s refusal
    // above: this rejection can be the one the screen shows.
    this.#failAllInFlight(new Error(this.#messages.workerRecreated()));
  }

  /**
   * Races one diarization step against `watchdogMs` and against a worker
   * crash (R20: "no phase waits forever"). The underlying call is not
   * cancellable — losing the race means the caller stops waiting, not that
   * the worker stops working, which is the honest trade: a message beats an
   * animation that never ends. `watchdogMs` is per-call so
   * `finishDiarization` can run against its own, larger budget.
   *
   * On a timeout, ALSO tears the worker down (`#recreateWorker`) so the
   * abandoned call's worker is never reused.
   */
  #watch<T>(call: Promise<T>, watchdogMs: number): Promise<T> {
    this.#busy = true;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        settle(() => reject(new Error(this.#messages.stalled())));
        this.#recreateWorker();
      }, watchdogMs);
      const fail = (error: unknown) => {
        this.#busy = false;
        settle(() => reject(error));
      };
      const settle = (finish: () => void) => {
        clearTimeout(timer);
        this.#inFlight.delete(fail);
        finish();
      };
      this.#inFlight.add(fail);
      call.then((value) => {
        this.#busy = false;
        settle(() => resolve(value));
      }, fail);
    });
  }

  /** Terminates the diarization worker, if `handle()` ever created it, and fails every in-flight step. */
  dispose(): void {
    this.#worker?.removeEventListener("error", this.#onError);
    this.#worker?.removeEventListener("message", this.#onMessage);
    this.#worker?.terminate();
    this.#worker = null;
    this.#diarizer = null;
    // A disposed engine must not leave a caller waiting on a worker that is
    // gone — fail every in-flight step with a localized message. Deliberately
    // NOT routed through #onError: that path reads event.message, which is
    // undefined for a plain Event, and would reject every caller with the
    // generic untranslated fallback.
    this.#failAllInFlight(new Error(this.#messages.workerRecreated()));
  }
}
