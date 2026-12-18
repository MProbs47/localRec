/**
 * CONTEXT.md **Engine**: the main-thread host over both model workers (ADR-0008). The transcription
 * worker is created eagerly, the diarization worker lazily (KTD15). `stopLive()` resolves only after
 * the trailing `final` block reaches `onSegment` (see `transcription.worker.ts`'s `stop()`). Workers
 * cannot run under Vitest, so `EngineDeps` injects the factory and the Comlink wrap.
 */
import * as Comlink from "comlink";
import type { DiagnosticsJournal } from "../diagnostics/journal";
import type { DiarizationWorkerApi } from "../diarization/diarizationWorkerApi";
import { t } from "../i18n";
import { isDiagnosticMessage } from "../worker/model/diagnosticMessage";
import type { TranscriptSegment } from "../worker/model/transcriptionEngine";
import type { TranscriptionLanguage } from "../worker/model/transcriptionLanguage";
import type { TranscriptMessage, WorkerApi } from "../worker/model/transcriptionWorkerApi";
import { DiarizationHost, type Diarizer, reasonMessage } from "./diarizationHost";
import type { WorkerLike } from "./workerLike";

export type EngineStatus = "absent" | "downloading" | "ready" | "failed";

/** Reset on every progress tick; catches a GPU-driver deadlock. Generous and NOT a download timeout: shader compilation can run long with no ticks. */
const STALL_WATCHDOG_MS = 180_000;

/** A fresh object on every change (`useSyncExternalStore`). */
export interface EngineSnapshot {
  readonly status: EngineStatus;
  readonly progress: number;
  readonly error: string | null;
}

type Listener = () => void;

export type { Diarizer, WorkerLike };

export interface EngineDeps {
  createTranscriptionWorker?: () => WorkerLike;
  wrapTranscriptionApi?: (worker: WorkerLike) => Comlink.Remote<WorkerApi>;
  createDiarizationWorker?: () => WorkerLike;
  wrapDiarizationApi?: (worker: WorkerLike) => Comlink.Remote<DiarizationWorkerApi>;
  hasWebGpu?: () => boolean;
  /** Injected so a test need not wait fifteen minutes; defaults to the host's step budget. */
  diarizationWatchdogMs?: number;
  /** Injected so a test need not wait thirty minutes; defaults to the host's separate, larger finish budget. */
  diarizationFinishWatchdogMs?: number;
  /** Records `PCM_CHUNK_REJECTED` (and, via the host, `MODEL_PREFETCH_FAILED`); absent: nothing is recorded. */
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

/** The `typeof navigator` guard is load-bearing: tests run under `environment: 'node'` (vitest.config.ts), where `navigator` is undeclared. */
function defaultHasWebGpu(): boolean {
  return (
    typeof navigator !== "undefined" && Boolean((navigator as Navigator & { gpu?: unknown }).gpu)
  );
}

/** `dispose()` is for owners OUTSIDE a component (tests); App must NOT call it from an effect cleanup: that caused the "model load stuck at 0 %" hang (see `onSegment` in `sessionController.ts`). */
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

  // Instance-level so `#onError` can tear both down on a mid-load crash; otherwise the stall timer
  // would later fire and overwrite the crash's `failed` status.
  #loadSettled = true;
  #stallTimer: ReturnType<typeof setTimeout> | undefined;

  /** At most one journal entry per live session: `feedAudio` fires per chunk and a dead worker would flood it. */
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

    // Raw `final` stream (it coexists with Comlink, see `transcription.worker.ts`); attached before the first `load()`/`start()`.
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

    // A DEAD worker never answers the in-flight call: the UI would sit at `downloading` 0 % with no error.
    this.#onError = (event) => {
      const detail = (event as unknown as Partial<ErrorEvent>).message;
      // `#finishLoad`, not `#publish`: it also tears down the stall watchdog.
      this.#finishLoad({
        status: "failed",
        error: detail ? t("engine.workerCrashedDetail", { detail }) : t("engine.workerCrashed"),
      });
    };
    this.#transcriptionWorker.addEventListener("error", this.#onError);
  }

  subscribe = (listener: Listener): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  getSnapshot = (): EngineSnapshot => this.#snapshot;

  #publish(patch: Partial<EngineSnapshot>): void {
    this.#status = patch.status ?? this.#status;
    this.#progress = patch.progress ?? this.#progress;
    if ("error" in patch) this.#error = patch.error ?? null;
    this.#snapshot = { status: this.#status, progress: this.#progress, error: this.#error };
    for (const listener of this.#listeners) listener();
  }

  #armStallTimer(): void {
    clearTimeout(this.#stallTimer);
    this.#stallTimer = setTimeout(() => {
      this.#finishLoad({
        status: "failed",
        error: t("engine.modelStalled"),
      });
    }, STALL_WATCHDOG_MS);
  }

  /** The single settle-path of a `load()`: `#loadSettled` makes any late resolve/reject/timer-fire a no-op. */
  #finishLoad(patch: Partial<EngineSnapshot>): void {
    this.#loadSettled = true;
    clearTimeout(this.#stallTimer);
    this.#stallTimer = undefined;
    this.#publish(patch);
  }

  /** Idempotent while `downloading`/`ready`; `failed` un-latches for a retry. WebGPU is prechecked so a browser without it does not waste a download. */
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
          if (this.#loadSettled) return; // stray tick after a stall/crash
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

  onSegment(cb: (message: TranscriptMessage) => void): () => void {
    this.#segmentListeners.add(cb);
    return () => {
      this.#segmentListeners.delete(cb);
    };
  }

  /** A failed `start()` publishes `failed`, so the engine never looks alive while hearing nothing. */
  startLive(language?: TranscriptionLanguage): void {
    this.#feedAudioErrorJournaled = false;
    this.#transcriptionApi.start(language).catch((error: unknown) => {
      this.#publish({
        status: "failed",
        error: reasonMessage(error),
      });
    });
  }

  /** A bound field (stable identity) so `liveCapture.start({ onPcm: engine.feedAudio })` needs no closure per render. */
  feedAudio = (chunk: Float32Array): void => {
    this.#transcriptionApi
      .feedAudio(Comlink.transfer(chunk, [chunk.buffer]))
      .catch((error: unknown) => {
        if (this.#feedAudioErrorJournaled) return;
        this.#feedAudioErrorJournaled = true;
        this.#journal?.append("PCM_CHUNK_REJECTED", reasonMessage(error));
      });
  };

  /** Resolves only AFTER the trailing `final` block was dispatched through `onSegment` (stop-ordering invariant): the raw `message` listener on the SAME worker fires synchronously first. */
  async stopLive(): Promise<void> {
    await this.#transcriptionApi.stop();
  }

  transcribeFile(
    pcm: Float32Array,
    onProgress?: (fraction: number) => void,
    language?: TranscriptionLanguage,
  ): Promise<TranscriptSegment[]> {
    return this.#transcriptionApi.transcribeFile(
      Comlink.transfer(pcm, [pcm.buffer]),
      onProgress ? Comlink.proxy(onProgress) : undefined,
      language,
    );
  }

  diarizer(): Diarizer {
    return this.#diarization.handle();
  }

  dispose(): void {
    clearTimeout(this.#stallTimer);
    this.#stallTimer = undefined;
    this.#transcriptionWorker.removeEventListener("message", this.#onMessage);
    this.#transcriptionWorker.removeEventListener("error", this.#onError);
    this.#transcriptionWorker.terminate();
    this.#diarization.dispose();
  }
}
