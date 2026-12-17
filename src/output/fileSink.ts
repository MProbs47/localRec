/**
 * `FileSink` lets the `.txt`/`.srt`/`.webm` writers append bytes without
 * knowing *where* those bytes end up. Two implementations, chosen by
 * feature detection, never a user toggle (KTD7): `FileSystemAccessSink`
 * (Chromium-desktop's File System Access API, live-mirrored to a chosen
 * folder) and `FallbackSink` (everywhere else — OPFS on the main thread,
 * offered back as `Blob`s for an end-of-session save-as). `FallbackSink`
 * must run on the main thread: OPFS's `createSyncAccessHandle()` exists
 * only in a dedicated Worker, so it reuses the same `createWritable()`-based
 * commit-window writer as the live mirror instead of a second write path.
 *
 * **Commit window, not per-append.** `createWritable({ keepExistingData:
 * true })` makes Chromium copy the entire existing file into the swap on
 * every open — reopening per `append()` would be O(n²) over a session,
 * fatal for a multi-hour `.webm`. `SelfHealingAppendableFile` instead holds
 * one writable open across a commit window and writes each `append()`
 * incrementally at a tracked position, committing only after
 * `maxAppendsPerCommit` appends or `maxCommitIntervalMs`. The file written
 * through this sink is the only durable copy of the recording, so a crash
 * can lose at most the current commit window — the accepted price of
 * staying callable from the main thread at all.
 *
 * **Permission revoked mid-session (R7): no data loss.** If a live-mirror
 * write or window `close()` throws, `append()`/`close()` reroutes
 * transparently to a lazily created `FallbackSink` shared by the whole
 * `FileSystemAccessSink` instance. Already-committed windows stay in the
 * real file; the current uncommitted window is replayed into the fallback
 * from an in-memory buffer, so nothing since the last commit is lost.
 * `FallbackSink` itself has nowhere further to degrade to — a write/commit
 * failure there propagates to the caller.
 *
 * **No handle persistence across a reload.** The chosen `DirectoryHandleLike`
 * lives only in memory for the running session, so every fresh page load
 * re-prompts «Ordner wählen» ("choose folder") rather than continuing a previously granted
 * folder.
 */

// --- Shared sink/file abstraction -----------------------------------------

export type FileSinkKind = "live-mirror" | "fallback";

/** One appendable output file (`.txt`, `.srt`, `.webm`, ...), independent of which sink is behind it. */
export interface AppendableFile {
  /** Appends `data` at the file's current end. Never rejects for a live-mirror permission failure — see file header. */
  append(data: Uint8Array): Promise<void>;
  /** Releases any resources this file holds open. Safe to call once the session is done. */
  close(): Promise<void>;
}

/** The router's output: either implementation satisfies this and nothing else (KTD1-style interchangeability). */
export interface FileSink {
  readonly kind: FileSinkKind;
  /**
   * The chosen output folder's display name, for a "gespeichert in …" message
   * (U12). File System Access exposes only the folder *name*, never a full OS
   * path — that's the most location detail a browser will ever give. Undefined
   * for the fallback sink (no folder was chosen; the R7 download flow applies).
   */
  readonly name?: string;
  /**
   * Open (creating if needed) one named output file. Call once per name per
   * session and keep the result — see file header.
   *
   * `options.truncate`: empties the file to 0 bytes before this session's
   * first append, instead of the default append-at-end. Needed because
   * output names are fixed (not per-session) and both sinks otherwise open
   * in append mode — without this, a second recording into the same
   * folder/fallback would concatenate onto whatever a PREVIOUS recording
   * left there, which is fatal for `.webm` (a demuxer only reads the first
   * WebM document in a file, so the read-back would silently hand back the
   * wrong recording). Defaults to `undefined` (append).
   */
  openFile(name: string, options?: { truncate?: boolean }): Promise<AppendableFile>;
  /**
   * Read one already-written file back. Rejects if it does not exist or
   * cannot be read — deliberately not `null`-on-failure, since a silent
   * `null` would send the caller back to keeping the recording in memory,
   * which the whole ranged design exists to avoid.
   *
   * Returns whatever was actually COMMITTED. A file still inside its commit
   * window has not been closed yet, so read it only after `close()`.
   */
  readFile(name: string): Promise<Blob>;
}

// --- File System Access structural surface — structural types instead of the ambient DOM lib, so this file stays Node/Vitest-testable against plain fakes ---

export type PermissionStateLike = "granted" | "denied" | "prompt";

export interface WritableFileStreamLike {
  write(params: { type: "write"; position: number; data: Uint8Array }): Promise<void>;
  close(): Promise<void>;
}

export interface FileHandleLike {
  createWritable(options: { keepExistingData: boolean }): Promise<WritableFileStreamLike>;
  /**
   * The committed file. `size` seeds the append position on (re)open; the bytes
   * themselves are what `FileSink.readFile` hands back. A real
   * `FileSystemFileHandle.getFile()` returns a `File`, which IS a `Blob`, so
   * this is the same call it always was — only the declared type stopped
   * throwing the content away.
   */
  getFile(): Promise<Blob>;
}

export interface DirectoryHandleLike {
  /** The folder's own name (real `FileSystemDirectoryHandle.name`) — the only location detail the browser exposes, surfaced for the "gespeichert in …" message. */
  readonly name?: string;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<FileHandleLike>;
  queryPermission(descriptor: { mode: "readwrite" }): Promise<PermissionStateLike>;
  requestPermission(descriptor: { mode: "readwrite" }): Promise<PermissionStateLike>;
}

/** The real global surface this file needs from `showDirectoryPicker` — reached through an injectable env, defaulting to `globalThis`, same pattern as `recorder.ts`'s `getMediaRecorderCtor`. */
export interface FileSystemAccessEnvLike {
  showDirectoryPicker?: (options?: { mode?: "read" | "readwrite" }) => Promise<DirectoryHandleLike>;
}

function getGlobalEnv(): FileSystemAccessEnvLike {
  return globalThis as unknown as FileSystemAccessEnvLike;
}

/** Pure feature detection — the entire router decision (KTD7: no user switch). Exported so callers can ask without duplicating the check. */
export function hasFileSystemAccess(env: FileSystemAccessEnvLike = getGlobalEnv()): boolean {
  return typeof env.showDirectoryPicker === "function";
}

/**
 * Whether `err` is a real `getFileHandle`/`getFile` "does not exist" answer
 * (a `NotFoundError` in a real browser) rather than some other read failure.
 * Checks `.name` structurally instead of `instanceof DOMException` — the spec
 * does not require `DOMException` to extend `Error`, and this file's own
 * tests use plain `Error`-with-`.name` fakes for the same reason `FileSink`'s
 * other structural types avoid the ambient DOM types. Used by
 * `FileSystemAccessSink.readFile` to tell "this source never had the name"
 * apart from a genuine failure that must propagate.
 */
function isNotFoundError(err: unknown): boolean {
  return (
    typeof err === "object" && err !== null && (err as { name?: unknown }).name === "NotFoundError"
  );
}

// --- Commit-window appendable file (shared by both sinks) -------------------

/**
 * Commit-window thresholds, shared by the live-mirror AND fallback sinks
 * (see file header for the O(n²)-copy rationale). Lean starting guesses — an
 * explicit hardware-milestone tuning point, not calibrated numbers.
 */
export const DEFAULT_MAX_APPENDS_PER_COMMIT = 8;
export const DEFAULT_MAX_COMMIT_INTERVAL_MS = 10_000;

export interface LiveMirrorCommitOptions {
  /** Commit (close + reopen) the current window after this many appends. */
  maxAppendsPerCommit?: number;
  /** Commit the current window once this long has passed since it opened, even below the append count. */
  maxCommitIntervalMs?: number;
  /** Injected clock (ms) — defaults to `Date.now`; overridden in tests for deterministic window timing. */
  now?: () => number;
}

/**
 * Wraps one output file backed by a `FileHandleLike` — the live-mirror's
 * user-chosen file, OR (see file header) the fallback's OPFS-root file; both
 * satisfy the same structural surface, so this is the one commit-window
 * writer for both. Holds a single writable open across a commit window,
 * writing each `append()` incrementally at the tracked position, and only
 * closes+reopens (the expensive `keepExistingData` copy) once per window —
 * see the file header for the crash-safety-vs-perf trade-off.
 *
 * `openFallback` is OPTIONAL. When given (the live-mirror's case), any
 * failure — a `write()` or a periodic window `close()` — silently and
 * permanently reroutes this file to a fallback opened through it, replaying
 * the current uncommitted window's bytes so none are lost (R7). When
 * omitted (the fallback sink's own case), the same failure instead
 * propagates to the caller: no fallback-of-a-fallback.
 */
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
  /** Chunks written since the last successful commit — replayed to the fallback if this window fails to commit (R7, no data loss). At most one window's worth. */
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
    // Track for a possible replay-on-degrade BEFORE attempting any FS op, so
    // a failing write's chunk is included in the fallback replay too.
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
      if (!this.#openFallback) throw err; // no further fallback available — propagate (see class doc)
      await this.#degrade();
    }
  }

  async close(): Promise<void> {
    if (!this.#degraded) {
      try {
        await this.#commit(); // final commit of any still-open window
      } catch (err) {
        if (!this.#openFallback) throw err; // no further fallback available — propagate (see class doc)
        await this.#degrade();
      }
    }
    await this.#degraded?.close();
  }

  /**
   * Closes the open window's writable (committing its writes to the real
   * file durably) and clears the replay buffer. No-op if no window is open.
   * May throw (a failing `close()`) — the caller degrades (or propagates) in
   * that case.
   */
  async #commit(): Promise<void> {
    const writable = this.#writable;
    if (!writable) return;
    this.#writable = null; // dead either way after this; never double-closed on the degrade path
    await writable.close();
    this.#uncommitted = []; // reached only on a *successful* close — the window is now durable
    this.#appendsInWindow = 0;
  }

  /**
   * R7: reroute this file to the fallback and replay every uncommitted-window
   * chunk into it, so nothing written since the last successful commit is
   * lost. Reached only once (guarded by the `#degraded` check in
   * `append`/`close`), and only when `openFallback` was given.
   */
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

// --- Fallback (OPFS-backed, download-at-end) sink --------------------------

/**
 * What `FallbackSink` needs to durably persist one named file: the same
 * `FileHandleLike` surface the live-mirror path uses, since a real OPFS
 * `FileSystemFileHandle` satisfies it structurally (see file header) — plus
 * a `getFile()` that returns a `Blob` (in a real browser it returns a
 * `File`, which IS a `Blob`, so this is the exact same call, not a second
 * one) for the end-of-session download (R7).
 */
export type FallbackFileHandle = FileHandleLike;

/** Opens (creating if needed) the durable backing store for one named fallback file. Injectable — the real implementation is the OPFS access point below; tests supply an in-memory fake. */
export type FallbackFileOpener = (name: string) => Promise<FallbackFileHandle>;

/**
 * The fallback's per-file object: reuses `SelfHealingAppendableFile`'s
 * commit-window writer with no `openFallback` (there is nowhere further to
 * degrade to — a write/commit failure here propagates). `toBlob()` is the
 * end-of-session download step, reusing the same OPFS handle's `getFile()`
 * that also seeded the initial append position.
 */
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

/**
 * R7/AE1's "record crash-safely in-app, then offer a save-as at the end".
 * Every named file gets its own OPFS-backed commit-window writer.
 * `collectDownloads()` reads every file written so far back as a `Blob`,
 * ready for a save-as prompt (not wired to any UI here).
 */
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
      // Reopening a name this sink already holds, WITH truncate — a speaker
      // export re-run, which writes the whole document again. The cached
      // writer's append position can't be emptied from the outside, so it is
      // closed and replaced by a fresh one over the truncated handle;
      // `collectDownloads` reads through the map, so it picks up the
      // replacement.
      await existing.close();
    }
    const handle = await this.#open(name);
    let initialSize: number;
    if (options?.truncate) {
      // Same truncate-on-open contract as `FileSystemAccessSink.openFile` —
      // the OPFS file backing this sink survives reloads too, so without
      // this a second recording using the fallback would inherit the
      // previous recording's bytes.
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

  /**
   * Reads a committed file back, through the writer this sink is already
   * holding. Deliberately does NOT open the name if it is unknown: the opener
   * CREATES on miss, so that path would answer a read for a file that was never
   * written with an empty blob — a truncated recording that looks valid, which
   * is the failure this whole read-back exists to avoid.
   */
  async readFile(name: string): Promise<Blob> {
    const open = this.#files.get(name);
    if (!open) throw new Error(`no fallback file named ${name} was written in this session`);
    return open.toBlob();
  }

  /**
   * Whether `name` was opened in THIS fallback session — lets a caller (Fix
   * A2, `FileSystemAccessSink.readFile`) distinguish "this file never
   * degraded here" from a real read failure without parsing `readFile`'s
   * error message, and without opening (and thus creating) the name as a
   * side effect the way calling `readFile` speculatively would.
   */
  hasFile(name: string): boolean {
    return this.#files.has(name);
  }

  /** Every file opened so far, as `Blob`s — the R7 save-as offer. Empty if nothing was ever written. */
  async collectDownloads(): Promise<Map<string, Blob>> {
    const result = new Map<string, Blob>();
    for (const [name, file] of this.#files) {
      result.set(name, await file.toBlob());
    }
    return result;
  }
}

// --- Fallback OPFS access point (manual milestone, not unit-tested) --------
//
// The real per-file backing store for `FallbackSink`: the OPFS root
// directory's own `getFileHandle()`/`removeEntry()`. Not reachable from any
// test — no OPFS in Node/Vitest; real OPFS `createWritable()`
// throughput/crash behavior is this unit's own manual milestone.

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

/**
 * The in-app "Alle Aufnahmen löschen" ("delete all recordings") wipe's OPFS
 * half. `FallbackSink` writes files directly at the OPFS root, so this
 * deletes the fixed set of names ever opened there: unconditional per-name
 * delete, no-op if a name is absent. Resolves quietly whenever OPFS isn't
 * available — cleanup, not a load-bearing step, so no error propagates.
 *
 * `FALLBACK_ARTIFACT_BASE_NAME` must stay in sync with
 * `recordingCoordinator.ts`'s `DEFAULT_BASE_NAME` ('transkript') —
 * deliberately duplicated, not imported (see docs/review-flaggen.md).
 */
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
        // already absent — a no-op, same as modelCache.ts's deleteFile
      }
    }
  } catch {
    // OPFS unavailable in this environment (jsdom/tests, or a browser
    // without it) — nothing to delete.
  }
}

// --- Live-mirror (File System Access) sink ---------------------------------

/**
 * R5/R6: the Chromium-desktop live-mirror `FileSink`, backed by one
 * `DirectoryHandleLike` chosen up front. All files that degrade mid-session
 * (R7) share a single lazily created `FallbackSink` instance, so
 * `collectFallbackDownloads()` returns every degraded file's data together.
 */
export class FileSystemAccessSink implements FileSink {
  readonly kind: FileSinkKind = "live-mirror";
  /** The chosen folder's name (for the "gespeichert in …" message) — see `FileSink.name`. */
  readonly name?: string;
  readonly #dir: DirectoryHandleLike;
  readonly #fallbackFileOpener: FallbackFileOpener | undefined;
  readonly #commitOptions: LiveMirrorCommitOptions;
  #fallback: FallbackSink | null = null;
  /** Names THIS instance has already degraded onto — the first degrade of a name truncates, an in-session replay of that SAME name appends. */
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
      // Empty the file to 0 bytes BEFORE seeding the append position. A
      // `createWritable({keepExistingData: false})` swap starts empty;
      // closing it immediately commits that empty swap over whatever was
      // there — the same swap-then-commit mechanic as normal writes, just
      // with an empty swap and no data.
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

  /**
   * Reads a committed file back by CONCATENATING both possible sources,
   * folder first then fallback — not an either/or preference. A file that
   * degraded mid-session has its bytes split across two places: the folder
   * copy is intact from byte 0 but missing the tail; the fallback holds only
   * what `#degrade()` replayed, so it is missing the HEAD (no EBML header,
   * not decodable alone). Neither is usable on its own — together, in write
   * order, they ARE the file.
   *
   * `getFileHandle` without `{ create: true }` rejects `NotFoundError` when
   * the folder never held this name — treated as "this source has nothing",
   * not rethrown; any other rejection is a real read failure and propagates.
   */
  async readFile(name: string): Promise<Blob> {
    const parts: Blob[] = [];
    let anyFound = false;

    try {
      const handle = await this.#dir.getFileHandle(name);
      parts.push(await handle.getFile());
      anyFound = true;
    } catch (err) {
      if (!isNotFoundError(err)) throw err; // a real folder-read failure must still surface, not be swallowed as "absent"
    }

    if (this.#fallback?.hasFile(name)) {
      parts.push(await this.#fallback.readFile(name)); // whatever landed from the degrade onward
      anyFound = true;
    }

    if (!anyFound) throw new Error(`no such file: ${name}`);
    return new Blob(parts);
  }

  #openFallbackFile(name: string): Promise<AppendableFile> {
    if (!this.#fallback)
      this.#fallback = new FallbackSink(this.#fallbackFileOpener, this.#commitOptions);
    // `defaultFallbackFileOpener` opens by NAME only, at a fixed OPFS-root
    // path with no per-recording uniqueness — a stale carryover from an
    // EARLIER recording's degrade could still be there. The FIRST degrade of
    // a name in THIS instance's lifetime truncates it; a SECOND degrade of
    // the same name within this instance is a replay onto its own earlier
    // degrade and must append, never truncate it away.
    const truncate = !this.#degradedNames.has(name);
    this.#degradedNames.add(name);
    return this.#fallback.openFile(name, { truncate });
  }

  /** Whether any file degraded to the internal fallback mid-session — read by the session controller to gate the download UX. */
  get degraded(): boolean {
    return this.#fallback !== null;
  }

  /** Every degraded file's data as `Blob`s, or an empty map if nothing ever degraded. */
  async collectFallbackDownloads(): Promise<Map<string, Blob>> {
    return this.#fallback ? this.#fallback.collectDownloads() : new Map();
  }
}

// --- Router (feature-detection decides, R5/AE1/KTD7) -----------------------

export interface FileSinkDependencies {
  /** Feature-detection & picker surface — defaults to `globalThis`. */
  env?: FileSystemAccessEnvLike;
  /** Where a live-mirror file's writes go once it degrades — defaults to a real OPFS-backed fallback. */
  fallbackFileOpener?: FallbackFileOpener;
  /** Commit-window tuning (see `LiveMirrorCommitOptions`), shared by the live-mirror sink AND the fallback sink — defaults apply if omitted. */
  commitOptions?: LiveMirrorCommitOptions;
}

/**
 * R5's "Ordner wählen" ("choose folder"): the fresh-choice entry point.
 * Feature-detects (KTD7 — no user switch); where the API is missing, returns
 * a `FallbackSink` straight away. Where it's present, triggers
 * `showDirectoryPicker()` (injected via `deps.env` in tests) and returns the
 * live-mirror sink. The chosen folder is not persisted across a reload.
 *
 * `mode: 'readwrite'` is mandatory, not cosmetic: without it the browser
 * grants read access only, and the first write then asks for permission
 * implicitly — which needs fresh user activation that a slow import's decode
 * step can outlast, failing the request. With `readwrite` the browser asks
 * once, inside the picker click, where activation is guaranteed present.
 */
export async function createFileSink(deps: FileSinkDependencies = {}): Promise<FileSink> {
  const env = deps.env ?? getGlobalEnv();
  if (!hasFileSystemAccess(env)) {
    return new FallbackSink(deps.fallbackFileOpener, deps.commitOptions);
  }
  const dir = await env.showDirectoryPicker!({ mode: "readwrite" });
  return new FileSystemAccessSink(dir, deps.fallbackFileOpener, deps.commitOptions);
}
