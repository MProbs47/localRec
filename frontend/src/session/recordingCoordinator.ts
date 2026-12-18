/** Output half of a Recording Session (lifecycle: ADR-0001). The `.webm` is the one durable copy, so a failed write must reach the user (R22). */

import type { AppendableFile, FileSink } from "../output/fileSink";
import { SrtWriter } from "../output/srtWriter";
import { TxtWriter } from "../output/txtWriter";
import type { WakeLockController } from "../runtime/wakeLock";
import type { SessionStore } from "../storage/sessionStore";

export interface FinalSegment {
  text: string;
  startMs: number;
  endMs: number;
}

export interface RecorderHandle {
  /** A returned promise resolves after the recorder's last chunk went to `onChunk`. */
  stop(): void | Promise<void>;
}

export type RecorderStarter = (onChunk: (blob: Blob) => void) => RecorderHandle | null;

export interface RecordingCoordinatorDeps {
  /** Opens the output sink. Called inside `start()` so a folder picker stays within the user gesture. */
  createSink: () => Promise<FileSink>;
  sessionStore: SessionStore;
  wakeLock?: WakeLockController | null;
  now?: () => number;
  newSessionId?: () => string;
  heartbeatIntervalMs?: number;
  setIntervalImpl?: (handler: () => void, ms: number) => number;
  clearIntervalImpl?: (id: number) => void;
  /** A write that failed (R22), reported while it happens; the coordinator keeps going (ADR-0001). */
  onPersistenceFailure?: (failure: { what: "audio" | "transcript"; error: unknown }) => void;
}

const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;

/** How long `stop()` waits for the recorder's last chunk. A chunk arriving later is dropped silently: the `.webm` is already closed. */
const RECORDER_END_WAIT_MS = 1000;

/** The one place a Run's base name is built: `transkript-YYYY-MM-DD-HHMM`, LOCAL time. All of a Run's files (also the `-sprecher.*` ones) share it. Keep in step with `RUN_FILE_NAME` in fileSink.ts. */
function runBaseName(startedAtMs: number): string {
  const d = new Date(startedAtMs);
  const two = (n: number) => String(n).padStart(2, "0");
  const date = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
  return `transkript-${date}-${two(d.getHours())}${two(d.getMinutes())}`;
}

/** The Recording Session's explicit lifecycle and its guards: ADR-0001. */
export type RecordingPhase = "idle" | "starting" | "active" | "stopping" | "stopped";

export class RecordingCoordinator {
  readonly #deps: RecordingCoordinatorDeps;
  readonly #now: () => number;
  readonly #newSessionId: () => string;
  readonly #heartbeatMs: number;
  readonly #setInterval: (handler: () => void, ms: number) => number;
  readonly #clearInterval: (id: number) => void;

  #txt: TxtWriter | null = null;
  #srt: SrtWriter | null = null;
  #audio: AppendableFile | null = null;
  /** Whether THIS session opened a `.webm`; `#audio` is cleared by `stop()` before the read-back. */
  #wroteAudio = false;
  #recorder: RecorderHandle | null = null;
  #sessionId: string | null = null;
  #outputName: string | null = null;
  /** The current Run's base name; set by `start()`, kept past `stop()` for the speaker files, replaced by the next `start()`. */
  #base: string | null = null;
  /** Retained past `stop()` for the post-hoc speaker export, with no second picker (ADR-0001); replaced by the next `start()`. */
  #sink: FileSink | null = null;
  #seq = 0;
  #heartbeatId: number | null = null;
  #phase: RecordingPhase = "idle";
  /** Serializes segment writes; `stop()` awaits it so the worker's trailing `final` is written BEFORE the writers close (ADR-0001). */
  #writeChain: Promise<void> = Promise.resolve();
  /** Serializes `.webm` chunk writes in arrival order; `stop()` awaits it before closing the file. */
  #audioChain: Promise<void> = Promise.resolve();

  constructor(deps: RecordingCoordinatorDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? (() => Date.now());
    this.#newSessionId = deps.newSessionId ?? (() => crypto.randomUUID());
    this.#heartbeatMs = deps.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.#setInterval = deps.setIntervalImpl ?? ((h, ms) => window.setInterval(h, ms));
    this.#clearInterval = deps.clearIntervalImpl ?? ((id) => window.clearInterval(id));
  }

  get active(): boolean {
    return this.#phase === "active";
  }

  /** The lifecycle phase (ADR-0001); App state projects from this instead of tracking its own booleans. */
  get phase(): RecordingPhase {
    return this.#phase;
  }

  get sessionId(): string | null {
    return this.#sessionId;
  }

  get outputName(): string | null {
    return this.#outputName;
  }

  get baseName(): string | null {
    return this.#base;
  }

  get sink(): FileSink | null {
    return this.#sink;
  }

  /** Reads the `.webm` back; relies on `start()`'s `{ truncate: true }` (ADR-0001). Call only after `stop()` has resolved: writers commit on close. */
  async readRecordedAudio(): Promise<Blob | null> {
    if (!this.#sink || !this.#base || !this.#wroteAudio) return null;
    return this.#sink.readFile(`${this.#base}.webm`);
  }

  /**
   * Opens output, persistence and wake lock, then starts the recorder. The sink opens first so a folder
   * picker still sees the user gesture; every file opens `{ truncate: true }`; the `.webm` writer exists
   * only once a recorder started (ADR-0001). Rejects leaving nothing half-open.
   */
  async start(startRecorder: RecorderStarter): Promise<void> {
    // The flip to `starting` must stay synchronous, before the first `await` (ADR-0001).
    if (this.#phase !== "idle" && this.#phase !== "stopped") return;
    this.#phase = "starting";

    try {
      const base = runBaseName(this.#now());
      const sink = await this.#deps.createSink();
      this.#base = base;
      this.#sink = sink;
      this.#outputName = sink.name ?? null;
      const [txtFile, srtFile] = await Promise.all([
        sink.openFile(`${base}.txt`, { truncate: true }),
        sink.openFile(`${base}.srt`, { truncate: true }),
      ]);
      this.#txt = new TxtWriter(txtFile);
      this.#srt = new SrtWriter(srtFile);

      this.#recorder = startRecorder((blob) => {
        this.#enqueueAudio(blob);
      });
      this.#wroteAudio = false;
      if (this.#recorder) {
        const webmFile = await sink.openFile(`${base}.webm`, { truncate: true });
        this.#audio = webmFile;
        this.#wroteAudio = true;
      }

      const sessionId = this.#newSessionId();
      this.#sessionId = sessionId;
      this.#seq = 0;
      await this.#deps.sessionStore.createSession(sessionId, this.#now());

      // Optional durability: a rejection must not fail the start.
      try {
        await this.#deps.wakeLock?.start();
      } catch {
        // proceeds without the screen lock
      }

      this.#heartbeatId = this.#setInterval(() => {
        void this.#deps.sessionStore.heartbeat(sessionId, this.#now());
      }, this.#heartbeatMs);

      this.#phase = "active";
    } catch (err) {
      await this.#rollbackStart();
      throw err;
    }
  }

  /** A chunk after `stop()` closed the file is dropped, not reported. */
  #enqueueAudio(blob: Blob): void {
    const file = this.#audio;
    if (!file) return;
    const buffer = blob.arrayBuffer(); // read at arrival; only the append waits its turn
    const previous = this.#audioChain;
    this.#audioChain = (async () => {
      await previous;
      try {
        await file.append(new Uint8Array(await buffer));
      } catch (error) {
        this.#deps.onPersistenceFailure?.({ what: "audio", error });
      }
    })();
  }

  /** Undoes a failed `start()` in reverse order, each step isolated. Close failures are NOT reported (R22 covers a running Recording; ADR-0001). The sink and its name stay, as after `stop()`. */
  async #rollbackStart(): Promise<void> {
    try {
      this.#recorder?.stop();
    } catch {
      // best-effort rollback
    }
    this.#recorder = null;

    const writers = [this.#audio, this.#srt, this.#txt];
    this.#audio = this.#srt = this.#txt = null;
    for (const writer of writers) {
      try {
        await writer?.close();
      } catch {
        // the start error is the one that matters
      }
    }

    this.#sessionId = null;
    this.#seq = 0;
    this.#wroteAudio = false;
    this.#phase = "idle";
  }

  /** Records one finalized segment into `SessionStore` and the `.txt`/`.srt` files. No-op outside `active`: a late `final` is dropped. */
  handleFinal(segment: FinalSegment): Promise<void> {
    if (this.#phase !== "active" || !this.#sessionId) return Promise.resolve();
    // `#writeChain` stays non-rejecting; the caller gets its own promise, which tests rely on.
    const done = this.#writeChain.then(() => this.#writeSegment(segment));
    this.#writeChain = done.catch((error: unknown) => {
      // Reported, not swallowed (R22); the caller's own `done` still rejects.
      this.#deps.onPersistenceFailure?.({ what: "transcript", error });
    });
    return done;
  }

  async #writeSegment(segment: FinalSegment): Promise<void> {
    // Re-check inside the queued turn: `stop()` may have run between enqueue and execution.
    if (!this.#sessionId) return;
    const seq = ++this.#seq;
    await this.#deps.sessionStore.appendSegment(
      {
        sessionId: this.#sessionId,
        seq,
        text: segment.text,
        startMs: segment.startMs,
        endMs: segment.endMs,
      },
      this.#now(),
    );
    await this.#txt?.writeSegment({ text: segment.text });
    await this.#srt?.writeSegment({
      text: segment.text,
      startMs: segment.startMs,
      endMs: segment.endMs,
    });
  }

  async #closeWriter(
    writer: { close(): Promise<void> } | null,
    what: "audio" | "transcript",
  ): Promise<void> {
    if (!writer) return;
    try {
      await writer.close();
    } catch (error) {
      this.#deps.onPersistenceFailure?.({ what, error });
    }
  }

  /** Ends the recording; idempotent. Waits (bounded) for the recorder's last chunk, then drains the writes before closing. */
  async stop(): Promise<void> {
    // Flip to `stopping` synchronously: a racing restart or second `stop()` is rejected (ADR-0001).
    if (this.#phase !== "active") return;
    this.#phase = "stopping";

    if (this.#heartbeatId !== null) {
      this.#clearInterval(this.#heartbeatId);
      this.#heartbeatId = null;
    }
    const recorder = this.#recorder;
    this.#recorder = null;
    let bound: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        recorder?.stop(),
        new Promise<void>((resolve) => {
          bound = setTimeout(resolve, RECORDER_END_WAIT_MS);
        }),
      ]);
    } catch {
      // a recorder that fails to stop still lets the Run end
    }
    clearTimeout(bound);
    const audio = this.#audio;
    this.#audio = null; // a chunk arriving from here on is dropped, so no append races close()
    await this.#audioChain;

    // Drain pending segment writes BEFORE closing the writers; `#phase` is 'stopping', so nothing new enqueues.
    await this.#writeChain;

    // Guarded individually: a rejecting close() must not leave `#phase` at 'stopping' (R22, ADR-0001).
    await this.#closeWriter(audio, "audio");
    await this.#closeWriter(this.#txt, "transcript");
    await this.#closeWriter(this.#srt, "transcript");
    this.#txt = this.#srt = null;

    const sessionId = this.#sessionId;
    this.#sessionId = null;
    if (sessionId) {
      // Flush the batched tail BEFORE closing.
      try {
        await this.#deps.sessionStore.flush(this.#now());
        await this.#deps.sessionStore.closeSession(sessionId, this.#now());
      } catch (error) {
        // No closeSession retry on purpose: left `active`, `recovery.ts` surfaces it next launch (ADR-0001).
        this.#deps.onPersistenceFailure?.({ what: "transcript", error });
      }
    }

    // Not a write failure, no problem code: a rejection must still let the phase settle below.
    try {
      await this.#deps.wakeLock?.stop();
    } catch {
      // Swallowed on purpose.
    }

    this.#phase = "stopped";
  }
}
