/** Main-thread host over the lazily-created diarization worker (ADR-0008); driven by `Engine`. */
import * as Comlink from "comlink";
import type { DiagnosticsJournal } from "../diagnostics/journal";
import type { DiarizationWorkerApi } from "../diarization/diarizationWorkerApi";
import { isDiagnosticMessage } from "../worker/model/diagnosticMessage";
import type { WorkerLike } from "./workerLike";

/** R20. Provisional and generous: a watchdog firing during healthy work is worse than none. Narrow once measured; do not widen it to silence a real stall. */
const DIARIZATION_STEP_WATCHDOG_MS = 900_000;

/** Own, larger budget for the whole-recording clustering (KTD6): O(segments²) or worse. Same posture as above. */
const DIARIZATION_FINISH_WATCHDOG_MS = 1_800_000;

export type Diarizer = Pick<
  DiarizationWorkerApi,
  "initialize" | "beginRangedDiarization" | "segmentAndEmbedRange" | "finishDiarization"
>;

/** Resolved at rejection time (the locale may change). Injected: `engine.ts` is the one file in `src/engine` allowed to import i18n (`trust/i18nBoundary.test.ts`). */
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
  /** One prefetch attempt per host, so a retried `load()` doesn't stack downloads. */
  #prefetched = false;
  #diarizer: Diarizer | null = null;
  readonly #inFlight = new Set<(error: unknown) => void>();
  /**
   * Tracks the WORKER, not the caller: set until the UNDERLYING Comlink promise settles, NOT until the
   * watchdog gives up, or a retry could start a second run on a worker still busy (two passes cannot
   * share one ORT session). Enforced only in `beginRangedDiarization`, the one call that starts a run.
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

  /** ~40 MB, so the Offline Promise covers the whole app. Never gates readiness; a failure is only journaled (SD-3), the lazy path in `diarizationRun.ts` remains. */
  prefetch(): void {
    if (this.#prefetched) return;
    this.#prefetched = true;

    // No progress: a second bar would suggest the app is not usable yet.
    this.handle()
      .initialize(() => {})
      .catch((error: unknown) => {
        this.#journal?.append("MODEL_PREFETCH_FAILED", reasonMessage(error));
      });
  }

  /** Creates the worker on the FIRST call, never during recording (KTD15: no GPU contention with live Whisper). */
  handle(): Diarizer {
    if (!this.#diarizer) {
      const worker = this.#createWorker();
      this.#worker = worker;
      // Without an `'error'` listener a dead worker never settles its Comlink promise and the step spins forever (R20).
      worker.addEventListener("error", this.#onError);
      worker.addEventListener("message", this.#onMessage);
      const remote = this.#wrapApi(worker);
      this.#diarizer = {
        initialize: (onProgress) =>
          this.#watch(remote.initialize(Comlink.proxy(onProgress)), this.#watchdogMs),
        beginRangedDiarization: (options) => {
          if (this.#busy) {
            // Localised: this message goes straight on screen (`annotationProblem` → `StoppedScreen`).
            return Promise.reject(new Error(this.#messages.busy()));
          }
          return this.#watch(remote.beginRangedDiarization(options), this.#watchdogMs);
        },
        // Transfers: the worker owns the buffer; a caller that still needs the range must pass a COPY (`postHocRun`).
        segmentAndEmbedRange: (token, pcm, rangeStartMs) =>
          this.#watch(
            remote.segmentAndEmbedRange(token, Comlink.transfer(pcm, [pcm.buffer]), rangeStartMs),
            this.#watchdogMs,
          ),
        finishDiarization: (token, options) =>
          this.#watch(remote.finishDiarization(token, options), this.#finishWatchdogMs),
      };
    }
    return this.#diarizer;
  }

  /** Shared by a crash and `#recreateWorker`: both mean "this worker will never answer again". */
  readonly #onError = (event: MessageEvent | Event): void => {
    const message =
      (event as unknown as { message?: string }).message ?? "diarization worker crashed";
    this.#failAllInFlight(new Error(message));
  };

  /** Anything but a diagnostic is Comlink's and ignored. */
  readonly #onMessage = (event: MessageEvent | Event): void => {
    const data = (event as MessageEvent<unknown>).data;
    if (isDiagnosticMessage(data)) this.#journal?.append(data.code, data.detail);
  };

  #failAllInFlight(error: unknown): void {
    for (const fail of [...this.#inFlight]) fail(error);
    this.#inFlight.clear();
  }

  /** Terminate and drop BOTH handles, else a retry re-enters the wedged worker. `#busy` is cleared on purpose: the abandoned promise never settles, so one stall would refuse speaker detection for the page's life. */
  #recreateWorker(): void {
    const worker = this.#worker;
    if (worker) {
      worker.removeEventListener("error", this.#onError);
      worker.removeEventListener("message", this.#onMessage);
      worker.terminate();
    }
    this.#worker = null;
    this.#diarizer = null;
    this.#busy = false;
    // Localised: this rejection can be the one the screen shows.
    this.#failAllInFlight(new Error(this.#messages.workerRecreated()));
  }

  /** R20 ("no phase waits forever"): the caller stops waiting, the worker does not stop; a timeout also tears the worker down. */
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

  dispose(): void {
    this.#worker?.removeEventListener("error", this.#onError);
    this.#worker?.removeEventListener("message", this.#onMessage);
    this.#worker?.terminate();
    this.#worker = null;
    this.#diarizer = null;
    // NOT routed through #onError: it reads event.message, undefined for a plain Event, giving the untranslated fallback.
    this.#failAllInFlight(new Error(this.#messages.workerRecreated()));
  }
}
