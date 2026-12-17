import type {
  DirectoryHandleLike,
  FallbackFileHandle,
  FallbackFileOpener,
  FileHandleLike,
  LiveMirrorCommitOptions,
  PermissionStateLike,
  WritableFileStreamLike,
} from "./fileSink";

// A never-committing clock default keeps the age threshold out of the way in
// tests that only exercise the append-count path; per-test clocks override it.
export const commitByCountOnly = (maxAppendsPerCommit: number): LiveMirrorCommitOptions => ({
  maxAppendsPerCommit,
  maxCommitIntervalMs: Number.MAX_SAFE_INTEGER,
  now: () => 0,
});

export const encode = (text: string) => new TextEncoder().encode(text);
export const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

export class FakeFileHandle implements FallbackFileHandle {
  #committed = new Uint8Array(0);
  writesLog: { position: number; length: number }[] = [];
  createWritableCalls = 0;
  failNextWrite = false;
  failNextClose = false;

  async getFile(): Promise<Blob> {
    return new Blob([this.#committed.slice().buffer as ArrayBuffer]);
  }

  async createWritable(options: { keepExistingData: boolean }): Promise<WritableFileStreamLike> {
    this.createWritableCalls++;
    // keepExistingData: true copies the committed file into the swap (normal
    // append-mode reopen); keepExistingData: false (Fix A1's truncate) starts
    // the swap empty, so an immediate close() with no writes commits an empty
    // file — exactly the real Chromium truncate-via-swap mechanic.
    let swap = options.keepExistingData ? this.#committed.slice() : new Uint8Array(0);
    return {
      write: async (params) => {
        if (this.failNextWrite) {
          this.failNextWrite = false;
          throw new Error("simulated write failure (e.g. permission revoked)");
        }
        const incoming = params.data;
        const end = params.position + incoming.length;
        if (end > swap.length) {
          const grown = new Uint8Array(end);
          grown.set(swap);
          swap = grown;
        }
        swap.set(incoming, params.position);
        this.writesLog.push({ position: params.position, length: incoming.length });
      },
      close: async () => {
        if (this.failNextClose) {
          this.failNextClose = false;
          throw new Error("simulated close failure (e.g. permission revoked before commit)");
        }
        this.#committed = swap; // commit: swap becomes the real file
      },
    };
  }

  /** The committed (durable) file contents — only reflects closed windows, never an open one. */
  get bytes(): Uint8Array {
    return this.#committed;
  }
}

export class FakeDirectoryHandle implements DirectoryHandleLike {
  readonly files = new Map<string, FakeFileHandle>();
  queryPermissionCalls = 0;
  requestPermissionCalls = 0;
  queryResult: PermissionStateLike;
  requestResult: PermissionStateLike;

  constructor(
    options: { queryResult?: PermissionStateLike; requestResult?: PermissionStateLike } = {},
  ) {
    this.queryResult = options.queryResult ?? "granted";
    this.requestResult = options.requestResult ?? "granted";
  }

  async getFileHandle(name: string, options?: { create?: boolean }): Promise<FileHandleLike> {
    let handle = this.files.get(name);
    if (!handle) {
      // Matches the real `FileSystemDirectoryHandle.getFileHandle`: without
      // `{ create: true }` a missing name is a NotFoundError rejection, not an
      // auto-vivified empty file — Fix A2's `readFile` depends on telling
      // "never written here" apart from a real read failure via exactly this.
      if (!options?.create) {
        const err = new Error(`NotFoundError: no file named "${name}" in this fake directory`);
        err.name = "NotFoundError";
        throw err;
      }
      handle = new FakeFileHandle();
      this.files.set(name, handle);
    }
    return handle;
  }

  async queryPermission(): Promise<PermissionStateLike> {
    this.queryPermissionCalls++;
    return this.queryResult;
  }

  async requestPermission(): Promise<PermissionStateLike> {
    this.requestPermissionCalls++;
    return this.requestResult;
  }
}

export function fakeFallbackFileOpener(): {
  opener: FallbackFileOpener;
  handles: Map<string, FakeFileHandle>;
} {
  const handles = new Map<string, FakeFileHandle>();
  const opener: FallbackFileOpener = async (name) => {
    let handle = handles.get(name);
    if (!handle) {
      handle = new FakeFileHandle();
      handles.set(name, handle);
    }
    return handle;
  };
  return { opener, handles };
}
