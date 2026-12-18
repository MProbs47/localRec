import { vi } from "vitest";
import type { AppendableFile, FileSink } from "../output/fileSink";
import {
  WakeLockController,
  type WakeLockProviderLike,
  type WakeLockSentinelLike,
} from "../runtime/wakeLock";
import { SessionStore } from "../storage/sessionStore";
import { type RecorderHandle, RecordingCoordinator } from "./recordingCoordinator";

// --- Fakes -----------------------------------------------------------------

export class FakeFile implements AppendableFile {
  readonly chunks: Uint8Array[] = [];
  closed = false;
  /** When set, `close()` rejects with this error instead of settling closed — models a real commit-window failure (finding #2). */
  failCloseWith: Error | null = null;
  async append(data: Uint8Array): Promise<void> {
    // A real FileSystemWritableFileStream throws once closed — model that so a
    // write racing past close() is a hard failure here, not a silent success.
    if (this.closed) throw new Error("append after close");
    this.chunks.push(data);
  }
  async close(): Promise<void> {
    if (this.failCloseWith) throw this.failCloseWith;
    this.closed = true;
  }
  text(): string {
    return this.chunks.map((c) => new TextDecoder().decode(c)).join("");
  }
  bytes(): number {
    return this.chunks.reduce((n, c) => n + c.byteLength, 0);
  }
}

export class FakeSink implements FileSink {
  readonly kind = "fallback" as const;
  readonly files = new Map<string, FakeFile>();
  /** The `options` each name was last opened with — lets tests verify Fix A1's truncate:true without touching fileSink.ts's real sinks. */
  readonly openOptions = new Map<string, { truncate?: boolean } | undefined>();
  async openFile(name: string, options?: { truncate?: boolean }): Promise<AppendableFile> {
    this.openOptions.set(name, options);
    const existing = this.files.get(name);
    // A real sink's `truncate: true` starts the name over; without it, the open file is reused.
    if (existing && !options?.truncate) return existing;
    const file = new FakeFile();
    this.files.set(name, file);
    return file;
  }
  async readFile(name: string): Promise<Blob> {
    const file = this.files.get(name);
    if (!file) throw new Error(`no such file: ${name}`);
    // Only a CLOSED file has committed bytes — same rule the real sinks follow,
    // modelled here so a read-before-stop fails in tests too.
    if (!file.closed) throw new Error(`still open: ${name}`);
    return new Blob(file.chunks as BlobPart[]);
  }
}

class FakeSentinel implements WakeLockSentinelLike {
  released = false;
  async release(): Promise<void> {
    this.released = true;
  }
}

function fakeWakeLock() {
  const sentinels: FakeSentinel[] = [];
  const provider: WakeLockProviderLike = {
    request: vi.fn(async () => {
      const s = new FakeSentinel();
      sentinels.push(s);
      return s;
    }),
  };
  return { controller: new WakeLockController(provider), sentinels, provider };
}

const nextTask = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * A fake recorder that exposes its `onChunk` so tests can push audio blobs. Like a real
 * `MediaRecorder`, `stop()` hands over the final chunk (`dataavailable`) in a later task and then
 * signals the end (`stop` event): here, the promise `stop()` returns resolves.
 */
function fakeRecorder() {
  let onChunk: ((b: Blob) => void) | null = null;
  let finalChunk: Blob | null = null;
  let silentAfterStop = false;
  const handle: RecorderHandle & { stopped: boolean } = {
    stopped: false,
    async stop() {
      this.stopped = true;
      if (silentAfterStop) return new Promise<void>(() => {}); // neither a final chunk nor an end
      await nextTask();
      if (finalChunk) onChunk?.(finalChunk);
      await nextTask();
    },
  };
  const start = (cb: (b: Blob) => void): RecorderHandle => {
    onChunk = cb;
    return handle;
  };
  return {
    start,
    handle,
    emit: (b: Blob) => onChunk?.(b),
    /** The chunk the recorder still delivers after `stop()` (a real one flushes its buffer). */
    queueFinalChunk: (b: Blob) => {
      finalChunk = b;
    },
    /** After `stop()` the recorder delivers nothing and never signals its end. */
    goSilentAfterStop: () => {
      silentAfterStop = true;
    },
  };
}

// --- Harness ---------------------------------------------------------------

let dbCounter = 0;
/** The harness's Run starts at 14:30 LOCAL time on 2026-12-18, so a Run's base name is the same literal in every time zone. */
const RUN_START_MS = new Date(2026, 11, 18, 14, 30).getTime();
let clock = RUN_START_MS;
export const now = () => (clock += 1000);
export const resetClock = () => {
  clock = RUN_START_MS;
};
/** Moves the clock to another LOCAL wall-clock time on the same day, e.g. for a second Run a minute later. */
export const setLocalTime = (hours: number, minutes: number) => {
  clock = new Date(2026, 11, 18, hours, minutes).getTime();
};
const nextDbName = () => `coord-db-${dbCounter++}`;

export interface Harness {
  coordinator: RecordingCoordinator;
  sink: FakeSink;
  store: SessionStore;
  wake: ReturnType<typeof fakeWakeLock>;
  recorder: ReturnType<typeof fakeRecorder>;
  heartbeats: Array<() => void>;
  createSink: ReturnType<typeof vi.fn>;
  persistenceFailures: { what: "audio" | "transcript"; error: unknown }[];
}

export function makeHarness(overrides: { createSink?: () => Promise<FileSink> } = {}): Harness {
  const sink = new FakeSink();
  const store = new SessionStore({ dbName: nextDbName() });
  const wake = fakeWakeLock();
  const recorder = fakeRecorder();
  const heartbeats: Array<() => void> = [];
  let idSeq = 0;
  const createSink = vi.fn(overrides.createSink ?? (async () => sink));
  const persistenceFailures: { what: "audio" | "transcript"; error: unknown }[] = [];

  const coordinator = new RecordingCoordinator({
    createSink,
    sessionStore: store,
    wakeLock: wake.controller,
    now,
    newSessionId: () => `sess-${idSeq++}`,
    heartbeatIntervalMs: 15_000,
    setIntervalImpl: (handler) => {
      heartbeats.push(handler);
      return heartbeats.length; // 1-based fake id
    },
    clearIntervalImpl: () => {},
    onPersistenceFailure: (failure) => persistenceFailures.push(failure),
  });

  return { coordinator, sink, store, wake, recorder, heartbeats, createSink, persistenceFailures };
}

/** The file a sink opened under `name`; fails the test with a clear message instead of a non-null assertion. */
export function openedFile(sink: FakeSink, name: string): FakeFile {
  const file = sink.files.get(name);
  if (!file) throw new Error(`not opened: ${name}`);
  return file;
}
