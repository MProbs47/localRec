/**
 * Where the writers' bytes end up, chosen by feature detection (KTD7); see ADR-0003. Keep: this file is the
 * recording's only durable copy; `FallbackSink` stays on the main thread; no writable reopen per `append()`
 * (O(n²)); the chosen handle is never persisted across a reload.
 */

export type FileSinkKind = "live-mirror" | "fallback";

export interface AppendableFile {
  /** Appends `data` at the file's current end. Never rejects for a live-mirror permission failure (ADR-0003). */
  append(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
}

export interface FileSink {
  readonly kind: FileSinkKind;
  /** The chosen folder's name (never a path) for the "gespeichert in …" message (U12); undefined for the fallback sink. */
  readonly name?: string;
  /** Open one named file; call once per name per session. `truncate` empties it first: names are fixed, so a second recording would else append onto the first (ADR-0003). */
  openFile(name: string, options?: { truncate?: boolean }): Promise<AppendableFile>;
  /** Reads a written file back. Rejects when missing or unreadable, never `null` (ADR-0003). Returns only what was COMMITTED: read after `close()`. */
  readFile(name: string): Promise<Blob>;
}

// Structural types, not the ambient DOM lib, so plain fakes work under Node.

export type PermissionStateLike = "granted" | "denied" | "prompt";

export interface WritableFileStreamLike {
  write(params: { type: "write"; position: number; data: Uint8Array }): Promise<void>;
  close(): Promise<void>;
}

export interface FileHandleLike {
  createWritable(options: { keepExistingData: boolean }): Promise<WritableFileStreamLike>;
  /** The committed file: `size` seeds the append position on (re)open, the bytes are what `FileSink.readFile` returns. A real `File` is a `Blob`. */
  getFile(): Promise<Blob>;
}

export interface DirectoryHandleLike {
  readonly name?: string;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<FileHandleLike>;
  queryPermission(descriptor: { mode: "readwrite" }): Promise<PermissionStateLike>;
  requestPermission(descriptor: { mode: "readwrite" }): Promise<PermissionStateLike>;
}

export interface FileSystemAccessEnvLike {
  showDirectoryPicker?: (options?: { mode?: "read" | "readwrite" }) => Promise<DirectoryHandleLike>;
}

function getGlobalEnv(): FileSystemAccessEnvLike {
  return globalThis as unknown as FileSystemAccessEnvLike;
}

export function hasFileSystemAccess(env: FileSystemAccessEnvLike = getGlobalEnv()): boolean {
  return typeof env.showDirectoryPicker === "function";
}

/** Whether `err` is a "does not exist" answer. Checks `.name`, not `instanceof DOMException` (the spec does not make it an `Error`; tests use plain fakes). */
function isNotFoundError(err: unknown): boolean {
  return (
    typeof err === "object" && err !== null && (err as { name?: unknown }).name === "NotFoundError"
  );
}

/** Commit-window thresholds for both sinks (ADR-0003): starting guesses, a hardware-milestone tuning point. */
const DEFAULT_MAX_APPENDS_PER_COMMIT = 8;
const DEFAULT_MAX_COMMIT_INTERVAL_MS = 10_000;

export interface LiveMirrorCommitOptions {
  maxAppendsPerCommit?: number;
  maxCommitIntervalMs?: number;
  now?: () => number;
}

/** The commit-window writer of both sinks (ADR-0003). With `openFallback` a failure reroutes to it and replays the uncommitted window (R7); without, it propagates. */
class SelfHealingAppendableFile implements AppendableFile {
  readonly #fileHandle: FileHandleLike;
  readonly #openFallback: (() => Promise<AppendableFile>) | undefined;
  readonly #maxAppends: number;
  readonly #maxWindowMs: number;
  readonly #now: () => number;

  #position: number;
  #writable: WritableFileStreamLike | null = null;
  #windowOpenedAt = 0;
  #appendsInWindow = 0;
  #uncommitted: Uint8Array[] = [];
  #degraded: AppendableFile | null = null;

  constructor(
    fileHandle: FileHandleLike,
    initialSize: number,
    openFallback: (() => Promise<AppendableFile>) | undefined,
    options: LiveMirrorCommitOptions = {},
  ) {
    this.#fileHandle = fileHandle;
    this.#position = initialSize;
    this.#openFallback = openFallback;
    this.#maxAppends = options.maxAppendsPerCommit ?? DEFAULT_MAX_APPENDS_PER_COMMIT;
    this.#maxWindowMs = options.maxCommitIntervalMs ?? DEFAULT_MAX_COMMIT_INTERVAL_MS;
    this.#now = options.now ?? (() => Date.now());
  }

  async append(data: Uint8Array): Promise<void> {
    if (this.#degraded) {
      await this.#degraded.append(data);
      return;
    }
    // Track BEFORE any FS op, so a failing write's chunk is replayed too.
    this.#uncommitted.push(data);
    try {
      if (!this.#writable) {
        this.#writable = await this.#fileHandle.createWritable({ keepExistingData: true });
        this.#windowOpenedAt = this.#now();
        this.#appendsInWindow = 0;
      }
      await this.#writable.write({ type: "write", position: this.#position, data });
      this.#position += data.byteLength;
      this.#appendsInWindow += 1;

      const dueByCount = this.#appendsInWindow >= this.#maxAppends;
      const dueByAge = this.#now() - this.#windowOpenedAt >= this.#maxWindowMs;
      if (dueByCount || dueByAge) {
        await this.#commit();
      }
    } catch (err) {
      if (!this.#openFallback) throw err; // no fallback-of-a-fallback
      await this.#degrade();
    }
  }

  async close(): Promise<void> {
    if (!this.#degraded) {
      try {
        await this.#commit(); // final commit of any still-open window
      } catch (err) {
        if (!this.#openFallback) throw err; // no fallback-of-a-fallback
        await this.#degrade();
      }
    }
    await this.#degraded?.close();
  }

  async #commit(): Promise<void> {
    const writable = this.#writable;
    if (!writable) return;
    this.#writable = null; // dead either way after this; never double-closed on the degrade path
    await writable.close();
    this.#uncommitted = []; // reached only on a *successful* close — the window is now durable
    this.#appendsInWindow = 0;
  }

  // Reached only once (guarded by the `#degraded` check in `append`/`close`).
  async #degrade(): Promise<void> {
    this.#writable = null;
    const fallback = await this.#openFallback!();
    this.#degraded = fallback;
    for (const chunk of this.#uncommitted) {
      await fallback.append(chunk);
    }
    this.#uncommitted = [];
  }
}

export type FallbackFileHandle = FileHandleLike;

export type FallbackFileOpener = (name: string) => Promise<FallbackFileHandle>;

class FallbackAppendableFile implements AppendableFile {
  readonly #file: AppendableFile;
  readonly #handle: FallbackFileHandle;

  constructor(
    handle: FallbackFileHandle,
    initialSize: number,
    commitOptions: LiveMirrorCommitOptions,
  ) {
    this.#handle = handle;
    this.#file = new SelfHealingAppendableFile(handle, initialSize, undefined, commitOptions);
  }

  append(data: Uint8Array): Promise<void> {
    return this.#file.append(data);
  }

  close(): Promise<void> {
    return this.#file.close();
  }

  toBlob(): Promise<Blob> {
    return this.#handle.getFile();
  }
}

export class FallbackSink implements FileSink {
  readonly kind: FileSinkKind = "fallback";
  readonly #open: FallbackFileOpener;
  readonly #commitOptions: LiveMirrorCommitOptions;
  readonly #files = new Map<string, FallbackAppendableFile>();

  constructor(
    open: FallbackFileOpener = defaultFallbackFileOpener,
    commitOptions: LiveMirrorCommitOptions = {},
  ) {
    this.#open = open;
    this.#commitOptions = commitOptions;
  }

  async openFile(name: string, options?: { truncate?: boolean }): Promise<AppendableFile> {
    const existing = this.#files.get(name);
    if (existing && !options?.truncate) return existing;
    if (existing) {
      // Re-open WITH truncate (a speaker export re-run): the cached writer's position can't be reset, so replace it.
      await existing.close();
    }
    const handle = await this.#open(name);
    let initialSize: number;
    if (options?.truncate) {
      const writable = await handle.createWritable({ keepExistingData: false });
      await writable.close();
      initialSize = 0;
    } else {
      const current = await handle.getFile(); // seeds the append position — 0 for a brand new OPFS file
      initialSize = current.size;
    }
    const file = new FallbackAppendableFile(handle, initialSize, this.#commitOptions);
    this.#files.set(name, file);
    return file;
  }

  /** Reads a committed file back. Must NOT open an unknown name: the opener CREATES on miss and would answer with an empty blob (ADR-0003). */
  async readFile(name: string): Promise<Blob> {
    const open = this.#files.get(name);
    if (!open) throw new Error(`no fallback file named ${name} was written in this session`);
    return open.toBlob();
  }

  /** Whether `name` was opened in THIS fallback session — a check that neither parses an error message nor creates the name. */
  hasFile(name: string): boolean {
    return this.#files.has(name);
  }

  async collectDownloads(): Promise<Map<string, Blob>> {
    const result = new Map<string, Blob>();
    for (const [name, file] of this.#files) {
      result.set(name, await file.toBlob());
    }
    return result;
  }
}

interface FallbackOpfsDirectoryLike {
  getFileHandle(name: string, options?: { create?: boolean }): Promise<FallbackFileHandle>;
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
}

function getOpfsStorage(): { getDirectory(): Promise<FallbackOpfsDirectoryLike> } {
  return (
    globalThis as unknown as {
      navigator: { storage: { getDirectory(): Promise<FallbackOpfsDirectoryLike> } };
    }
  ).navigator.storage;
}

async function defaultFallbackFileOpener(name: string): Promise<FallbackFileHandle> {
  const root = await getOpfsStorage().getDirectory();
  return root.getFileHandle(name, { create: true });
}

/** OPFS half of "Alle Aufnahmen löschen" ("delete all recordings"). Base name must stay in sync with `recordingCoordinator.ts`'s `DEFAULT_BASE_NAME` (duplicated on purpose, ADR-0003). */
const FALLBACK_ARTIFACT_BASE_NAME = "transkript";
const FALLBACK_ARTIFACT_NAMES = [
  `${FALLBACK_ARTIFACT_BASE_NAME}.txt`,
  `${FALLBACK_ARTIFACT_BASE_NAME}.srt`,
  `${FALLBACK_ARTIFACT_BASE_NAME}.webm`,
  `${FALLBACK_ARTIFACT_BASE_NAME}-sprecher.txt`,
  `${FALLBACK_ARTIFACT_BASE_NAME}-sprecher.srt`,
];

export async function deleteFallbackArtifacts(): Promise<void> {
  try {
    const root = await getOpfsStorage().getDirectory();
    for (const name of FALLBACK_ARTIFACT_NAMES) {
      try {
        await root.removeEntry(name);
      } catch {
        // already absent
      }
    }
  } catch {
    // OPFS unavailable
  }
}

export class FileSystemAccessSink implements FileSink {
  readonly kind: FileSinkKind = "live-mirror";
  readonly name?: string;
  readonly #dir: DirectoryHandleLike;
  readonly #fallbackFileOpener: FallbackFileOpener | undefined;
  readonly #commitOptions: LiveMirrorCommitOptions;
  #fallback: FallbackSink | null = null;
  /** Names already degraded onto: the first degrade of a name truncates, a replay of the SAME name appends (ADR-0003). */
  readonly #degradedNames = new Set<string>();

  constructor(
    dir: DirectoryHandleLike,
    fallbackFileOpener?: FallbackFileOpener,
    commitOptions: LiveMirrorCommitOptions = {},
  ) {
    this.#dir = dir;
    this.name = dir.name;
    this.#fallbackFileOpener = fallbackFileOpener;
    this.#commitOptions = commitOptions;
  }

  async openFile(name: string, options?: { truncate?: boolean }): Promise<AppendableFile> {
    const fileHandle = await this.#dir.getFileHandle(name, { create: true });
    let initialSize: number;
    if (options?.truncate) {
      // Empty the file BEFORE seeding the append position: close an empty `keepExistingData: false` swap.
      const writable = await fileHandle.createWritable({ keepExistingData: false });
      await writable.close();
      initialSize = 0;
    } else {
      const file = await fileHandle.getFile();
      initialSize = file.size;
    }
    return new SelfHealingAppendableFile(
      fileHandle,
      initialSize,
      () => this.#openFallbackFile(name),
      this.#commitOptions,
    );
  }

  /** Concatenates folder then fallback: a degraded file is split across both. `NotFoundError` means "nothing here", any other rejection propagates (ADR-0003). */
  async readFile(name: string): Promise<Blob> {
    const parts: Blob[] = [];
    let anyFound = false;

    try {
      const handle = await this.#dir.getFileHandle(name);
      parts.push(await handle.getFile());
      anyFound = true;
    } catch (err) {
      if (!isNotFoundError(err)) throw err; // a real read failure must surface, not read as "absent"
    }

    if (this.#fallback?.hasFile(name)) {
      parts.push(await this.#fallback.readFile(name));
      anyFound = true;
    }

    if (!anyFound) throw new Error(`no such file: ${name}`);
    return new Blob(parts);
  }

  #openFallbackFile(name: string): Promise<AppendableFile> {
    if (!this.#fallback)
      this.#fallback = new FallbackSink(this.#fallbackFileOpener, this.#commitOptions);
    // FIRST degrade of a name truncates (stale OPFS carryover), a SECOND must append (ADR-0003).
    const truncate = !this.#degradedNames.has(name);
    this.#degradedNames.add(name);
    return this.#fallback.openFile(name, { truncate });
  }

  get degraded(): boolean {
    return this.#fallback !== null;
  }

  async collectFallbackDownloads(): Promise<Map<string, Blob>> {
    return this.#fallback ? this.#fallback.collectDownloads() : new Map();
  }
}

export interface FileSinkDependencies {
  env?: FileSystemAccessEnvLike;
  fallbackFileOpener?: FallbackFileOpener;
  commitOptions?: LiveMirrorCommitOptions;
}

/** R5's "Ordner wählen" ("choose folder"). `mode: "readwrite"` is mandatory: the browser asks once, inside the picker click (ADR-0003). */
export async function createFileSink(deps: FileSinkDependencies = {}): Promise<FileSink> {
  const env = deps.env ?? getGlobalEnv();
  if (!hasFileSystemAccess(env)) {
    return new FallbackSink(deps.fallbackFileOpener, deps.commitOptions);
  }
  const dir = await env.showDirectoryPicker!({ mode: "readwrite" });
  return new FileSystemAccessSink(dir, deps.fallbackFileOpener, deps.commitOptions);
}
