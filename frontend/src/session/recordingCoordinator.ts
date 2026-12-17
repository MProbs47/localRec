/**
 * The recording-session coordinator: the output/persistence half of a
 * Recording Session — opens the `FileSink`, writes `.txt`/`.srt`/`.webm`,
 * mirrors segments into `SessionStore` for crash recovery, and holds the
 * screen Wake Lock. The `.webm` this coordinator writes is the recording's
 * one durable copy and the post-hoc pipeline's one input — a failed write
 * here must reach the user rather than being swallowed (R22).
 *
 * Reality boundary: `createSink`, `startRecorder` and OPFS cannot run under
 * Vitest — they are injected, so lifecycle logic is tested with fakes while
 * the hardware edges stay a manual milestone.
 */

import { AudioWriter } from "../output/audioWriter";
import type { FileSink } from "../output/fileSink";
import { SrtWriter } from "../output/srtWriter";
import { TxtWriter } from "../output/txtWriter";
import type { WakeLockController } from "../runtime/wakeLock";
import type { SessionStore } from "../storage/sessionStore";

/** One finalized transcript segment (the worker's `final` message) — matches `SegmentRecord` minus the store-owned `sessionId`/`seq`. */
export interface FinalSegment {
  text: string;
  startMs: number;
  endMs: number;
}

/** A running MediaRecorder capture the coordinator can stop. Wraps `startOpusRecorder`; `null` when no recorder could start (unsupported / no stream). */
export interface RecorderHandle {
  stop(): void;
}

/** Starts the parallel audio capture, routing each chunk to `onChunk`. Returns `null` if recording audio isn't possible (the transcript path still runs). */
export type RecorderStarter = (onChunk: (blob: Blob) => void) => RecorderHandle | null;

export interface RecordingCoordinatorDeps {
  /** Opens the output sink — a fresh `createFileSink()` (folder picker), or the one already chosen this session. Called inside `start()` so a picker stays within the user gesture. */
  createSink: () => Promise<FileSink>;
  /** IndexedDB session store (U6) for crash-recoverable segment persistence. */
  sessionStore: SessionStore;
  /** Screen Wake Lock (U7), or `null` where the platform has none. */
  wakeLock?: WakeLockController | null;
  /** Wall clock (ms) for session/segment timestamps — injectable for tests. Defaults to `Date.now`. */
  now?: () => number;
  /** Unique session id generator — injectable for tests. Defaults to `crypto.randomUUID()`. */
  newSessionId?: () => string;
  /** Base name for the output files (`<base>.txt` etc.). Defaults to `transkript`. */
  baseName?: string;
  /** Heartbeat cadence (ms). Defaults to `DEFAULT_HEARTBEAT_INTERVAL_MS`. */
  heartbeatIntervalMs?: number;
  /** Injectable timers (tests). Default to `window.setInterval`/`clearInterval`. */
  setIntervalImpl?: (handler: () => void, ms: number) => number;
  clearIntervalImpl?: (id: number) => void;
  /**
   * A failure to PERSIST — an audio chunk or a transcript segment that could
   * not be written (R22), reported while it happens rather than at the end.
   * The coordinator keeps going either way: a refused write must not end an
   * otherwise-fine recording.
   */
  onPersistenceFailure?: (failure: { what: "audio" | "transcript"; error: unknown }) => void;
}

const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
const DEFAULT_BASE_NAME = "transkript";

/**
 * The Recording Session's explicit lifecycle. `start()` is only legal from
 * `idle`/`stopped`, `stop()` only from `active`, and the guard flips
 * synchronously before the first `await` so a re-entrant call can't slip
 * through the gap. A failed start rolls back to `idle`.
 */
export type RecordingPhase = "idle" | "starting" | "active" | "stopping" | "stopped";

export class RecordingCoordinator {
  readonly #deps: RecordingCoordinatorDeps;
  readonly #now: () => number;
  readonly #newSessionId: () => string;
  readonly #base: string;
  readonly #heartbeatMs: number;
  readonly #setInterval: (handler: () => void, ms: number) => number;
  readonly #clearInterval: (id: number) => void;

  #txt: TxtWriter | null = null;
  #srt: SrtWriter | null = null;
  #audio: AudioWriter | null = null;
  /** Whether THIS session opened a `.webm` at all — `#audio` is cleared by `stop()`, and the read-back happens after that. */
  #wroteAudio = false;
  #recorder: RecorderHandle | null = null;
  #sessionId: string | null = null;
  #outputName: string | null = null;
  /**
   * The output sink opened in `start()`, retained past `stop()` so the
   * post-hoc annotate stage (Phase D, U18/U21) can write the speaker-labeled
   * `-sprecher.txt`/`.srt` export files to the SAME chosen folder without
   * re-prompting a picker. Only `close()`d writers are torn down on stop; the
   * sink (a directory handle) stays usable. Overwritten on the next `start()`.
   */
  #sink: FileSink | null = null;
  #seq = 0;
  #heartbeatId: number | null = null;
  #phase: RecordingPhase = "idle";
  /**
   * Serializes segment writes so a burst of `final`s can't interleave the
   * txt/srt appends, and — critically — gives `stop()` something to await so
   * the LAST segment (the one the worker emits *during* its own `stop()`,
   * often the whole short-recording transcript) is fully written to the files
   * BEFORE the writers are closed. Without this drain the trailing `final`
   * loses a race against `stop()` closing the txt/srt writers and the export
   * files come out empty even though the audio (`.webm`, a separate path) and
   * the on-screen transcript are fine.
   */
  #writeChain: Promise<void> = Promise.resolve();

  constructor(deps: RecordingCoordinatorDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? (() => Date.now());
    this.#newSessionId = deps.newSessionId ?? (() => crypto.randomUUID());
    this.#base = deps.baseName ?? DEFAULT_BASE_NAME;
    this.#heartbeatMs = deps.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.#setInterval = deps.setIntervalImpl ?? ((h, ms) => window.setInterval(h, ms));
    this.#clearInterval = deps.clearIntervalImpl ?? ((id) => window.clearInterval(id));
  }

  /** True only while a recording is live (`phase === 'active'`). Retained for callers that just need the boolean; `phase` exposes the full lifecycle. */
  get active(): boolean {
    return this.#phase === "active";
  }

  /** The Recording Session's current lifecycle phase (ADR-0001). App state projects from this instead of tracking its own booleans. */
  get phase(): RecordingPhase {
    return this.#phase;
  }

  /** The id of the session currently being recorded, or `null` between recordings. */
  get sessionId(): string | null {
    return this.#sessionId;
  }

  /** The chosen output folder's name (File System Access exposes only the name, never a full path), or `null` for the fallback sink / before the first recording. For the "gespeichert in …" message (U12). */
  get outputName(): string | null {
    return this.#outputName;
  }

  /**
   * The output sink from the most recent `start()`, still open after `stop()`
   * — the post-hoc annotate stage (U18/U21) writes the speaker-labeled export
   * files to it (same folder, no re-prompt). `null` before the first recording.
   */
  get sink(): FileSink | null {
    return this.#sink;
  }

  /**
   * The recording this coordinator just wrote, read back from the `.webm`
   * file — keeps the whole recording off the heap instead of accumulating
   * every `MediaRecorder` chunk in memory. Relies on `start()` opening the
   * file with `{ truncate: true }`: since `#base` is fixed, without that a
   * second recording would append onto the first and this would read back
   * the wrong one (mediabunny only demuxes the first WebM document).
   * `null` only when no recorder ever ran. Call only after `stop()` has
   * resolved — the writers commit on close.
   */
  async readRecordedAudio(): Promise<Blob | null> {
    if (!this.#sink || !this.#wroteAudio) return null;
    return this.#sink.readFile(`${this.#base}.webm`);
  }

  /**
   * Opens output + persistence + wake lock for a new recording and starts the
   * audio recorder. The sink is opened first so a `showDirectoryPicker()`
   * inside `createSink` still sees the caller's user gesture. Rejects (leaving
   * nothing half-open) if the sink can't be opened.
   *
   * The `.webm` `AudioWriter` is only created once `startRecorder` returns a
   * handle, so a transcript-only recording leaves no empty `.webm` behind.
   *
   * Every file opens `{ truncate: true }`: `#base` never changes across
   * recordings, so append-mode would silently grow this recording onto
   * whatever a previous one left under the same name — for `.webm` that means
   * the wrong recording gets read back (see `readRecordedAudio`).
   */
  async start(startRecorder: RecorderStarter): Promise<void> {
    // Aggregate guard: legal only from a settled phase, and the transition to
    // `starting` is synchronous — before the first `await` — so a re-entrant
    // `start()` is rejected here instead of opening a second session.
    if (this.#phase !== "idle" && this.#phase !== "stopped") return;
    this.#phase = "starting";

    try {
      // Output first (may prompt the folder picker — must stay in the gesture).
      const sink = await this.#deps.createSink();
      this.#sink = sink;
      this.#outputName = sink.name ?? null;
      const [txtFile, srtFile] = await Promise.all([
        sink.openFile(`${this.#base}.txt`, { truncate: true }),
        sink.openFile(`${this.#base}.srt`, { truncate: true }),
      ]);
      this.#txt = new TxtWriter(txtFile);
      this.#srt = new SrtWriter(srtFile);

      // Best-effort: a platform without MediaRecorder, or the imported-file
      // path, still records the transcript alone (startRecorder returns null).
      // Only open the `.webm` file once there is actually a recorder for it.
      this.#recorder = startRecorder((blob) => {
        // Not fire-and-forget (R22): a chunk the disk refused means the
        // recording is no longer being saved, and the user has to learn that.
        void this.#audio?.writeChunk(blob).catch((error: unknown) => {
          this.#deps.onPersistenceFailure?.({ what: "audio", error });
        });
      });
      this.#wroteAudio = false;
      if (this.#recorder) {
        const webmFile = await sink.openFile(`${this.#base}.webm`, { truncate: true });
        this.#audio = new AudioWriter(webmFile);
        this.#wroteAudio = true;
      }

      // Persistence: open the crash-recoverable session.
      const sessionId = this.#newSessionId();
      this.#sessionId = sessionId;
      this.#seq = 0;
      await this.#deps.sessionStore.createSession(sessionId, this.#now());

      // Wake Lock is optional durability, never a hard failure — swallow a
      // rejection and record anyway.
      try {
        await this.#deps.wakeLock?.start();
      } catch {
        // best-effort; the recording proceeds without the screen lock
      }

      this.#heartbeatId = this.#setInterval(() => {
        void this.#deps.sessionStore.heartbeat(sessionId, this.#now());
      }, this.#heartbeatMs);

      this.#phase = "active";
    } catch (err) {
      // Undo what was opened (reverse order), then `idle` so the user can retry
      // (e.g. re-pick the folder); the caller still sees the original error.
      await this.#rollbackStart();
      throw err;
    }
  }

  /**
   * Best-effort undo of a failed `start()`, in reverse order of opening. Every
   * step is isolated so one failure neither skips the next step nor replaces
   * the start error. Ends in phase `idle`. Close failures are NOT reported through
   * `onPersistenceFailure`: nothing was being recorded yet. The sink and its
   * name stay, as after `stop()`.
   */
  async #rollbackStart(): Promise<void> {
    if (this.#heartbeatId !== null) {
      try {
        this.#clearInterval(this.#heartbeatId);
      } catch {
        // best-effort rollback
      }
      this.#heartbeatId = null;
    }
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
        // best-effort rollback: the start error is the one that matters
      }
    }

    this.#sessionId = null;
    this.#seq = 0;
    this.#wroteAudio = false;
    this.#phase = "idle";
  }

  /**
   * Records one finalized segment: assigns the monotone `seq`, mirrors it into
   * `SessionStore` (crash recovery) and appends it to the `.txt`/`.srt` files
   * (export truth). No-op before `start()`/after `stop()` — a late `final`
   * message arriving just after stop is dropped, matching the worker's own
   * late-`feedAudio` handling.
   */
  handleFinal(segment: FinalSegment): Promise<void> {
    if (this.#phase !== "active" || !this.#sessionId) return Promise.resolve();
    // Queue behind any earlier segment write; keep `#writeChain` non-rejecting
    // (so a single failed write can't break the drain) but hand this call its
    // own promise so a direct `await handleFinal(...)` still sees this write's
    // result (the unit tests rely on that).
    const done = this.#writeChain.then(() => this.#writeSegment(segment));
    this.#writeChain = done.catch((error: unknown) => {
      // Keeps the chain non-rejecting so one failed write cannot break the
      // drain — but the failure is reported rather than swallowed (R22). The
      // caller's own `done` still rejects, so an awaiting caller is unaffected.
      this.#deps.onPersistenceFailure?.({ what: "transcript", error });
    });
    return done;
  }

  async #writeSegment(segment: FinalSegment): Promise<void> {
    // Re-check inside the queued turn: `stop()` may have run between enqueue
    // and execution (it drains the chain first, so this stays true only for
    // writes that were enqueued before the stop).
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

  /** Closes one output writer, catching and reporting a rejection rather than letting it propagate. */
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

  /**
   * Cleanly ends the recording: stops the heartbeat + recorder, flushes and
   * closes the writers/sink, closes the `SessionStore` session (so it is NOT a
   * crash candidate next start) and releases the wake lock. Idempotent —
   * a second call is a no-op.
   *
   * Ordering note (hardware milestone): `recorder.stop()` flushes MediaRecorder's
   * final chunk asynchronously (`dataavailable` after `stop()`), so on a real
   * browser the very last audio chunk can land after the `.webm` writer has
   * closed. The transcript (`.txt`/`.srt`/`SessionStore`) is unaffected; tuning
   * the audio tail is a manual milestone.
   */
  async stop(): Promise<void> {
    // Only an active recording can be stopped. Flip to `stopping` synchronously
    // so a racing restart is rejected by `start()`'s guard until we settle,
    // and so a second `stop()` stays idempotent.
    if (this.#phase !== "active") return;
    this.#phase = "stopping";

    if (this.#heartbeatId !== null) {
      this.#clearInterval(this.#heartbeatId);
      this.#heartbeatId = null;
    }
    this.#recorder?.stop();
    this.#recorder = null;

    // Drain every still-pending segment write BEFORE closing the writers, so
    // the worker's trailing `final` (emitted during its own stop, and enqueued
    // by the caller before this runs) reaches the txt/srt files. `#phase` is
    // already 'stopping' above, so nothing new can enqueue past this point.
    await this.#writeChain;

    // Guarded individually: a rejecting close() must not leave `#phase` stuck
    // at 'stopping' forever, bricking the record button. Each failure is
    // reported on the same write-failure problem channel (R22).
    await this.#closeWriter(this.#audio, "audio");
    await this.#closeWriter(this.#txt, "transcript");
    await this.#closeWriter(this.#srt, "transcript");
    this.#audio = this.#txt = this.#srt = null;

    const sessionId = this.#sessionId;
    this.#sessionId = null;
    if (sessionId) {
      // Flush any still-batched trailing segment durably BEFORE closing, so a
      // clean stop never loses the tail.
      try {
        await this.#deps.sessionStore.flush(this.#now());
        await this.#deps.sessionStore.closeSession(sessionId, this.#now());
      } catch (error) {
        // Deliberately no closeSession retry on this path — leaving it `active` makes it
        // a crash candidate `recovery.ts` surfaces next launch, which is
        // correct when the tail couldn't be persisted.
        this.#deps.onPersistenceFailure?.({ what: "transcript", error });
      }
    }

    // Guarded like the writer closes above: losing the wake lock is not
    // a write failure and has no problem code of its own — a rejection here
    // must still let the phase settle below, not brick the record button.
    try {
      await this.#deps.wakeLock?.stop();
    } catch {
      // Deliberately swallowed: nothing to report and nothing to retry — the phase settles below.
    }

    // Settled: `stopped` allows a fresh `start()` (the coordinator is reused
    // across recordings) while remaining distinct from `idle` for UI projection.
    this.#phase = "stopped";
  }
}
