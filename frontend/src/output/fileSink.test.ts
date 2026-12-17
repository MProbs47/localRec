// Reality boundary: neither the File System Access API nor OPFS exist in
// Node/Vitest (see `fileSink.ts`'s header). Every fake below implements
// exactly the narrow structural interface the production code depends on,
// so the router/append/permission-fallback logic in `fileSink.ts` runs for
// real against these fakes — nothing about *that* logic is mocked away.
// Real picker/live-write/OPFS behavior stays the plan's documented manual
// milestone.
import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createFileSink,
  type DirectoryHandleLike,
  deleteFallbackArtifacts,
  type FallbackFileHandle,
  type FallbackFileOpener,
  FallbackSink,
  type FileHandleLike,
  type FileSystemAccessEnvLike,
  FileSystemAccessSink,
  hasFileSystemAccess,
  type LiveMirrorCommitOptions,
  type PermissionStateLike,
  type WritableFileStreamLike,
} from "./fileSink";

// A never-committing clock default keeps the age threshold out of the way in
// tests that only exercise the append-count path; per-test clocks override it.
const commitByCountOnly = (maxAppendsPerCommit: number): LiveMirrorCommitOptions => ({
  maxAppendsPerCommit,
  maxCommitIntervalMs: Number.MAX_SAFE_INTEGER,
  now: () => 0,
});

const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

// --- Fakes: File System Access side ---------------------------------------

/**
 * Models the real Chromium FileSystemWritableFileStream commit semantics
 * that the commit-window design hinges on: `createWritable({ keepExisting
 * data: true })` opens a **swap** buffer seeded from the committed file;
 * `write()` mutates only that swap; the committed file (`bytes`,
 * `getFile().size`) updates ONLY on a successful `close()`. Uncommitted
 * writes are therefore invisible in `bytes` until their window is closed —
 * exactly why a mid-window degrade must replay the uncommitted bytes to the
 * fallback (they never reached the real file).
 *
 * Implements `FallbackFileHandle` (not just `FileHandleLike`) so this ONE
 * fake serves both the live-mirror sink's file handle AND the fallback
 * sink's OPFS-root file handle — exactly like production, where a single
 * real `FileSystemFileHandle` (be it FSA-picker- or OPFS-root-sourced)
 * satisfies both structurally (see `fileSink.ts`'s header). `getFile()`
 * returns a real `Blob`, which already has `.size`, so it satisfies
 * `FileHandleLike.getFile()`'s narrower `{size}` contract too.
 */
class FakeFileHandle implements FallbackFileHandle {
  #committed = new Uint8Array(0);
  writesLog: { position: number; length: number }[] = [];
  createWritableCalls = 0;
  failNextWrite = false;
  failNextClose = false;

  async getFile(): Promise<Blob> {
    // `.slice().buffer` cast to plain `ArrayBuffer`: TS 7's generic
    // `Uint8Array<ArrayBufferLike>` (from `#committed`'s `new Uint8Array(0)`
    // literal) isn't structurally assignable to `BlobPart`'s stricter
    // `ArrayBufferView<ArrayBuffer>` — a test-only typing wrinkle, not a
    // runtime concern (a fresh standalone copy either way).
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

class FakeDirectoryHandle implements DirectoryHandleLike {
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

// --- Fakes: OPFS fallback side --------------------------------------------
//
// Reuses the SAME `FakeFileHandle` as the live-mirror side above (no second
// fake) — proving, at the test level, the exact structural reuse the
// production code relies on: one `FileHandleLike`-shaped fake backs both
// the live-mirror file and the fallback's OPFS-root file.

function fakeFallbackFileOpener(): {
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

/**
 * A stand-in for the OPFS root that `navigator.storage.getDirectory()` resolves to. It
 * implements only the two calls the production OPFS access point makes (`getFileHandle`,
 * `removeEntry`), over the same `FakeFileHandle`. Whether a real OPFS behaves this way is not
 * verifiable here — these tests pin what the module asks of the root, not what OPFS does.
 */
function fakeOpfsRoot(existing: string[] = []) {
  const files = new Map<string, FakeFileHandle>(existing.map((n) => [n, new FakeFileHandle()]));
  const createRequests: (boolean | undefined)[] = [];
  const removeAttempts: string[] = [];
  const root = {
    async getFileHandle(name: string, options?: { create?: boolean }) {
      createRequests.push(options?.create);
      let handle = files.get(name);
      if (!handle) {
        handle = new FakeFileHandle();
        files.set(name, handle);
      }
      return handle;
    },
    async removeEntry(name: string) {
      removeAttempts.push(name);
      if (!files.delete(name)) {
        const err = new Error(`NotFoundError: no entry named "${name}" in this fake OPFS root`);
        err.name = "NotFoundError";
        throw err;
      }
    },
  };
  const bytesOf = (name: string): Uint8Array => {
    const handle = files.get(name);
    if (!handle) throw new Error(`fake OPFS root holds no file named "${name}"`);
    return handle.bytes;
  };
  return { root, files, bytesOf, createRequests, removeAttempts };
}

function stubOpfs(root: unknown): void {
  vi.stubGlobal("navigator", { storage: { getDirectory: async () => root } });
}

function envWithPicker(dir: DirectoryHandleLike): FileSystemAccessEnvLike {
  return { showDirectoryPicker: async () => dir };
}

/** Same picker, but records the options it was called with — for the `mode: 'readwrite'` assertion below. */
function recordingEnvWithPicker(dir: DirectoryHandleLike): {
  env: FileSystemAccessEnvLike;
  calls: ({ mode?: "read" | "readwrite" } | undefined)[];
} {
  const calls: ({ mode?: "read" | "readwrite" } | undefined)[] = [];
  return {
    env: {
      showDirectoryPicker: async (options) => {
        calls.push(options);
        return dir;
      },
    },
    calls,
  };
}

const envWithoutPicker: FileSystemAccessEnvLike = {};

// ============================================================================
// Router (test scenario 1, AE1, R5-R7): feature detection alone decides,
// no user configuration.
// ============================================================================

describe("hasFileSystemAccess", () => {
  it("is true when showDirectoryPicker exists on the env", () => {
    expect(hasFileSystemAccess(envWithPicker(new FakeDirectoryHandle()))).toBe(true);
  });

  it("is false when showDirectoryPicker is missing", () => {
    expect(hasFileSystemAccess(envWithoutPicker)).toBe(false);
  });
});

describe("createFileSink (test scenario 1, AE1)", () => {
  it("returns the live-mirror sink when File System Access is available", async () => {
    const dir = new FakeDirectoryHandle();
    const sink = await createFileSink({ env: envWithPicker(dir) });

    expect(sink.kind).toBe("live-mirror");
    expect(sink).toBeInstanceOf(FileSystemAccessSink);
  });

  // Regression (Testperson-Bug 2026-07-27): without `mode: 'readwrite'` the
  // browser hands out a read-only handle, and the first write asks for the
  // permission implicitly — which needs a fresh user activation and therefore
  // died with "User activation is required to request permissions" whenever
  // something slow (an import's decode) sat between the click and that write.
  it("asks the picker for 'readwrite' up front, inside the choosing click", async () => {
    const dir = new FakeDirectoryHandle();
    const { env, calls } = recordingEnvWithPicker(dir);

    await createFileSink({ env });

    expect(calls).toEqual([{ mode: "readwrite" }]);
  });

  it("returns the fallback sink when File System Access is unavailable — no user configuration involved", async () => {
    const { opener } = fakeFallbackFileOpener();
    const sink = await createFileSink({ env: envWithoutPicker, fallbackFileOpener: opener });

    expect(sink.kind).toBe("fallback");
    expect(sink).toBeInstanceOf(FallbackSink);
  });
});

describe("feature detection and routing against the global environment", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("hasFileSystemAccess() without an env is false when the global scope has no showDirectoryPicker", () => {
    expect(hasFileSystemAccess()).toBe(false);
  });

  it("hasFileSystemAccess() without an env is true once the global scope offers showDirectoryPicker", () => {
    vi.stubGlobal("showDirectoryPicker", async () => new FakeDirectoryHandle());

    expect(hasFileSystemAccess()).toBe(true);
  });

  it("createFileSink() without dependencies asks the global picker and returns the live-mirror sink", async () => {
    const dir = new FakeDirectoryHandle();
    const options: unknown[] = [];
    vi.stubGlobal("showDirectoryPicker", async (opts: unknown) => {
      options.push(opts);
      return dir;
    });

    const sink = await createFileSink();

    expect(sink.kind).toBe("live-mirror");
    expect(options).toEqual([{ mode: "readwrite" }]);
  });

  it("createFileSink() without dependencies returns the fallback sink when the global scope has no picker", async () => {
    const sink = await createFileSink();

    expect(sink.kind).toBe("fallback");
    expect(sink.name).toBeUndefined();
  });
});

// ============================================================================
// Append position/byte bookkeeping (test scenario 3): keepExistingData must
// never lose earlier bytes, and writes must land at the correct offset.
// ============================================================================

describe("FileSystemAccessSink: append position bookkeeping (test scenario 3)", () => {
  it("a fresh (empty) file starts appending at position 0, committed on close()", async () => {
    const dir = new FakeDirectoryHandle();
    const sink = new FileSystemAccessSink(dir, undefined, commitByCountOnly(8));
    const file = await sink.openFile("session.txt");

    await file.append(encode("hello "));
    await file.close(); // commits the still-open window
    const fakeFile = dir.files.get("session.txt")!;
    expect(decode(fakeFile.bytes)).toBe("hello ");
    expect(fakeFile.writesLog).toEqual([{ position: 0, length: 6 }]);
  });

  it("resumes appending at the existing file size for a non-empty file (reopen mid-session)", async () => {
    const dir = new FakeDirectoryHandle();
    const preExisting = new FakeFileHandle();
    // Write AND close so the bytes are committed and getFile().size reflects them.
    const w = await preExisting.createWritable({ keepExistingData: true });
    await w.write({ type: "write", position: 0, data: encode("already-there|") });
    await w.close();
    dir.files.set("session.txt", preExisting);

    const sink = new FileSystemAccessSink(dir, undefined, commitByCountOnly(8));
    const file = await sink.openFile("session.txt");
    await file.append(encode("new-bytes"));
    await file.close();

    expect(decode(preExisting.bytes)).toBe("already-there|new-bytes");
  });
});

describe("FileSystemAccessSink: append position bookkeeping (test scenario 3)", () => {
  it("sequential appends across a window never overwrite earlier bytes; positions stay contiguous, including over a commit", async () => {
    const dir = new FakeDirectoryHandle();
    // maxAppendsPerCommit=2: the 3 appends span TWO windows (commit after #2),
    // proving keepExistingData preserves bytes across an actual reopen.
    const sink = new FileSystemAccessSink(dir, undefined, commitByCountOnly(2));
    const file = await sink.openFile("session.txt");

    await file.append(encode("one "));
    await file.append(encode("two ")); // crosses maxAppendsPerCommit -> commit (close)
    await file.append(encode("three")); // reopens a new window at position 8
    await file.close();

    const fakeFile = dir.files.get("session.txt")!;
    expect(decode(fakeFile.bytes)).toBe("one two three");
    expect(fakeFile.writesLog).toEqual([
      { position: 0, length: 4 },
      { position: 4, length: 4 },
      { position: 8, length: 5 },
    ]);
    expect(fakeFile.createWritableCalls).toBe(2); // two windows for three appends — not one-per-append
  });

  it("holds ONE writable open across a commit window: M appends below the threshold produce far fewer createWritable calls than M (the O(n^2)-copy fix)", async () => {
    const dir = new FakeDirectoryHandle();
    const sink = new FileSystemAccessSink(dir, undefined, commitByCountOnly(8));
    const file = await sink.openFile("session.txt");

    for (let i = 0; i < 7; i++) await file.append(encode("x")); // 7 < 8 -> all in one window
    const fakeFile = dir.files.get("session.txt")!;
    expect(fakeFile.createWritableCalls).toBe(1); // NOT 7 — the whole point of the fix

    await file.close(); // commits the window
    expect(decode(fakeFile.bytes)).toBe("xxxxxxx");
  });
});

describe("FileSystemAccessSink: append position bookkeeping (test scenario 3)", () => {
  it("commits and reopens once the append-count threshold is crossed (a new createWritable per window)", async () => {
    const dir = new FakeDirectoryHandle();
    const sink = new FileSystemAccessSink(dir, undefined, commitByCountOnly(3));
    const file = await sink.openFile("session.txt");

    await file.append(encode("a")); // window 1: 1 append
    await file.append(encode("b")); // window 1: 2 appends
    await file.append(encode("c")); // window 1: 3 -> commit (close)
    const fakeFile = dir.files.get("session.txt")!;
    expect(fakeFile.createWritableCalls).toBe(1);
    expect(decode(fakeFile.bytes)).toBe("abc"); // committed after the 3rd append's close

    await file.append(encode("d")); // window 2 opens
    expect(fakeFile.createWritableCalls).toBe(2);
    await file.close();
    expect(decode(fakeFile.bytes)).toBe("abcd");
  });

  it("commits by the age threshold via the injected clock, even below the append count", async () => {
    const dir = new FakeDirectoryHandle();
    let clock = 0;
    const sink = new FileSystemAccessSink(dir, undefined, {
      maxAppendsPerCommit: 1_000, // never hit by count in this test
      maxCommitIntervalMs: 500,
      now: () => clock,
    });
    const file = await sink.openFile("session.txt");

    await file.append(encode("a")); // window opens at t=0, 1 append, not due
    const fakeFile = dir.files.get("session.txt")!;
    expect(decode(fakeFile.bytes)).toBe(""); // still uncommitted (window open)
    expect(fakeFile.createWritableCalls).toBe(1);

    clock = 600; // 600ms since the window opened >= 500ms threshold
    await file.append(encode("b")); // this append's post-write check commits
    expect(decode(fakeFile.bytes)).toBe("ab"); // committed
    expect(fakeFile.createWritableCalls).toBe(1); // still one window — commit closes it

    await file.append(encode("c")); // reopens window 2
    expect(fakeFile.createWritableCalls).toBe(2);
  });
});

// ============================================================================
// openFile({truncate: true}) (Fix A1, plan 011): a fixed output name
// (DEFAULT_BASE_NAME) is not per-session-unique, so without an explicit
// truncate a second recording into the same folder/fallback would
// concatenate onto a previous one's bytes — fatal for `.webm` (mediabunny
// demuxes only the FIRST WebM document in a file). Covers both sinks, the
// unchanged append default, and the degrade path's explicit non-truncation.
// ============================================================================

describe("openFile({truncate: true}) (Fix A1)", () => {
  it("FileSystemAccessSink: without options, openFile still appends — unchanged default", async () => {
    const dir = new FakeDirectoryHandle();
    const sink = new FileSystemAccessSink(dir, undefined, commitByCountOnly(8));

    const first = await sink.openFile("session.txt");
    await first.append(encode("first|"));
    await first.close();

    const second = await sink.openFile("session.txt"); // no options -> append, exactly like before this fix
    await second.append(encode("second"));
    await second.close();

    expect(decode(dir.files.get("session.txt")!.bytes)).toBe("first|second");
  });

  it("FileSystemAccessSink: {truncate: true} empties a previously-written file before the new session appends", async () => {
    const dir = new FakeDirectoryHandle();
    // Two separate sink instances over the SAME folder — exactly what two
    // successive RecordingCoordinator.start() calls produce (each calls
    // createSink() fresh; the folder/its files are what persists).
    const sinkA = new FileSystemAccessSink(dir, undefined, commitByCountOnly(8));
    const fileA = await sinkA.openFile("transkript.webm");
    await fileA.append(encode("meeting-A-bytes"));
    await fileA.close();
    expect(decode(dir.files.get("transkript.webm")!.bytes)).toBe("meeting-A-bytes");

    const sinkB = new FileSystemAccessSink(dir, undefined, commitByCountOnly(8));
    const fileB = await sinkB.openFile("transkript.webm", { truncate: true });
    await fileB.append(encode("meeting-B-bytes"));
    await fileB.close();

    // Meeting A's bytes are gone, not concatenated in front of B's — the
    // whole point: the file IS meeting B now, by construction.
    expect(decode(dir.files.get("transkript.webm")!.bytes)).toBe("meeting-B-bytes");
  });
});

describe("openFile({truncate: true}) (Fix A1)", () => {
  it("FallbackSink: {truncate: true} empties a previously-written OPFS file before the new session appends", async () => {
    const { opener, handles } = fakeFallbackFileOpener();
    const sinkA = new FallbackSink(opener);
    const fileA = await sinkA.openFile("transkript.webm");
    await fileA.append(encode("meeting-A-bytes"));
    await fileA.close();

    // A fresh FallbackSink over the SAME opener/handles — the OPFS file
    // itself survives a reload, unlike the sink object wrapping it.
    const sinkB = new FallbackSink(opener);
    const fileB = await sinkB.openFile("transkript.webm", { truncate: true });
    await fileB.append(encode("meeting-B-bytes"));
    await fileB.close();

    expect(decode(handles.get("transkript.webm")!.bytes)).toBe("meeting-B-bytes");
  });

  /**
   * `FallbackSink` caches one writer per name and hands the SAME one back on a
   * reopen — correct for the live `.txt`/`.srt` writers, but it would defeat
   * truncate for the one-shot speaker export, which reopens the same name to
   * write the whole document again ("Neu erkennen"). A truncating reopen
   * therefore closes the cached writer and replaces it.
   */
  it("FallbackSink: a truncating reopen of an already-open name replaces it instead of appending", async () => {
    const { opener, handles } = fakeFallbackFileOpener();
    const sink = new FallbackSink(opener);

    const first = await sink.openFile("transkript-sprecher.txt", { truncate: true });
    await first.append(encode("erste-erkennung"));
    await first.close();

    const second = await sink.openFile("transkript-sprecher.txt", { truncate: true });
    expect(second).not.toBe(first); // not the cached writer, which would append
    await second.append(encode("zweite-erkennung"));
    await second.close();

    expect(decode(handles.get("transkript-sprecher.txt")!.bytes)).toBe("zweite-erkennung");
    // Still reachable through the sink's own read/download path.
    expect(await (await sink.readFile("transkript-sprecher.txt")).text()).toBe("zweite-erkennung");
  });
});

describe("openFile({truncate: true}) (Fix A1)", () => {
  it("FallbackSink: without options, openFile still appends — unchanged default", async () => {
    const { opener, handles } = fakeFallbackFileOpener();
    const sink = new FallbackSink(opener);
    const first = await sink.openFile("session.txt");
    await first.append(encode("first|"));
    await first.close();

    expect(decode(handles.get("session.txt")!.bytes)).toBe("first|");
  });

  /**
   * The degrade path (`FileSystemAccessSink.#openFallbackFile`) must NEVER
   * truncate a REPLAY: a second degrade of the same name within the SAME
   * sink instance's lifetime (e.g. the speaker export's truncate-reopen for
   * "Neu erkennen" degrading a second time) reroutes to a fallback file this
   * instance's own EARLIER degrade already wrote to, and truncating on open
   * would discard those already-replayed bytes out from under the reroute.
   */
  it("a second degrade of the same name in the SAME sink instance appends — never truncates its own earlier replay", async () => {
    const dir = new FakeDirectoryHandle();
    const { opener } = fakeFallbackFileOpener();
    const sink = new FileSystemAccessSink(dir, opener, commitByCountOnly(1));

    // First degrade of 'session.txt' in this instance's lifetime.
    const first = await sink.openFile("session.txt");
    dir.files.get("session.txt")!.failNextWrite = true;
    await first.append(encode("first-degrade|"));
    await first.close();
    expect(sink.degraded).toBe(true);

    // Reopened truncating (the "Neu erkennen" re-run pattern), and degrades
    // AGAIN — the second degrade of the SAME name in this same instance.
    const second = await sink.openFile("session.txt", { truncate: true });
    dir.files.get("session.txt")!.failNextWrite = true;
    await second.append(encode("second-degrade"));

    const downloads = await sink.collectFallbackDownloads();
    expect(decode(new Uint8Array(await downloads.get("session.txt")!.arrayBuffer()))).toBe(
      "first-degrade|second-degrade",
    );
  });
});

describe("openFile({truncate: true}) (Fix A1)", () => {
  /**
   * Finding #5: the truncate branch above (Fix A1) empties the LIVE-MIRROR
   * file on a fresh recording, but a name that degrades belongs to a fixed,
   * cross-session OPFS file (`defaultFallbackFileOpener` opens by name only —
   * no per-recording uniqueness). Without this fix, a SECOND recording that
   * degrades onto a name an EARLIER recording already degraded onto (a
   * different `FileSystemAccessSink` instance, same fixed name) appended
   * behind the first recording's bytes instead of replacing them.
   */
  it("(#5) a new recording (a fresh sink instance) that degrades onto a previously-degraded name truncates, not appends", async () => {
    const { opener } = fakeFallbackFileOpener(); // shared OPFS-root opener, as real OPFS is across recordings

    // Recording 1 degrades onto 'session.txt'.
    const dir1 = new FakeDirectoryHandle();
    const sink1 = new FileSystemAccessSink(dir1, opener, commitByCountOnly(1));
    const file1 = await sink1.openFile("session.txt");
    dir1.files.get("session.txt")!.failNextWrite = true;
    await file1.append(encode("recording-one|"));
    await file1.close();
    expect(sink1.degraded).toBe(true);

    // Recording 2: a FRESH sink instance (Fix A1 already truncates the
    // live-mirror file itself) that also degrades onto the SAME fixed name.
    const dir2 = new FakeDirectoryHandle();
    const sink2 = new FileSystemAccessSink(dir2, opener, commitByCountOnly(1));
    const file2 = await sink2.openFile("session.txt", { truncate: true });
    dir2.files.get("session.txt")!.failNextWrite = true;
    await file2.append(encode("recording-two"));

    const downloads = await sink2.collectFallbackDownloads();
    // Only recording 2's bytes — recording 1's leftover fallback bytes must
    // not be inherited.
    expect(decode(new Uint8Array(await downloads.get("session.txt")!.arrayBuffer()))).toBe(
      "recording-two",
    );
  });
});

// ============================================================================
// R7 edge case (test scenario 4): revoked permission -> clean fallback,
// no data loss, at both the router level and mid-session.
// ============================================================================

describe("R7 edge case: revoked permission -> clean fallback, no data loss", () => {
  it("a mid-session write failure reroutes to the fallback: committed windows stay put, the uncommitted window + later bytes are not lost", async () => {
    const dir = new FakeDirectoryHandle();
    const { opener, handles } = fakeFallbackFileOpener();
    // maxAppendsPerCommit=1 so the first append commits durably to the real
    // file before the failure — that's the "already committed bytes remain".
    const sink = new FileSystemAccessSink(dir, opener, commitByCountOnly(1));
    const file = await sink.openFile("session.txt");

    await file.append(encode("committed|")); // committed (window of 1 -> immediate close)
    const fakeFile = dir.files.get("session.txt")!;
    expect(decode(fakeFile.bytes)).toBe("committed|");

    fakeFile.failNextWrite = true; // revoked permission on the next window's write
    await expect(file.append(encode("failed-chunk|"))).resolves.toBeUndefined(); // never throws

    // Already-committed bytes at the real location are untouched.
    expect(decode(fakeFile.bytes)).toBe("committed|");
    expect(sink.degraded).toBe(true);

    await file.append(encode("after-degrade"));

    // Nothing dropped: the failing chunk and everything after it landed in
    // the fallback; the earlier committed bytes stayed in the real file.
    const downloads = await sink.collectFallbackDownloads();
    const fallbackText = decode(new Uint8Array(await downloads.get("session.txt")!.arrayBuffer()));
    expect(fallbackText).toBe("failed-chunk|after-degrade");
    expect(handles.get("session.txt")).toBeDefined();
  });
});

describe("R7 edge case: revoked permission -> clean fallback, no data loss", () => {
  /**
   * Fix A2. The read-back (plan 011, U1 step 12) has to answer with what was
   * actually recorded, and after a mid-session degrade the two halves live in
   * two places, truncated at OPPOSITE ends: the folder copy is intact from
   * byte 0 but stops at the moment of the failure (missing the tail); the
   * fallback holds only what `#degrade()` replayed — `#uncommitted` — because
   * `#degrade()` opens a brand-new fallback file and never copies the
   * folder's already-committed bytes into it, so the fallback is missing the
   * HEAD (no EBML header — not decodable on its own). Preferring one source
   * over the other (the old rule here) loses whichever half that source
   * doesn't have; concatenating folder-then-fallback is the only reading that
   * reconstructs the actual recording.
   */
  it("readFile concatenates the folder's committed prefix with the fallback's degrade-onward bytes, in order", async () => {
    const dir = new FakeDirectoryHandle();
    const { opener } = fakeFallbackFileOpener();
    const sink = new FileSystemAccessSink(dir, opener, commitByCountOnly(1));
    const file = await sink.openFile("audio.webm");

    await file.append(encode("before|"));
    dir.files.get("audio.webm")!.failNextWrite = true;
    await file.append(encode("after-degrade"));
    await file.close();

    expect(sink.degraded).toBe(true);
    // The folder copy really is short — this is exactly why concatenation,
    // not a single winner, is required.
    expect(decode(dir.files.get("audio.webm")!.bytes)).toBe("before|");
    expect(decode(new Uint8Array(await (await sink.readFile("audio.webm")).arrayBuffer()))).toBe(
      "before|after-degrade",
    );
  });
});

describe("R7 edge case: revoked permission -> clean fallback, no data loss", () => {
  it("readFile falls through to the folder for a file that never degraded, even in a session where another one did", async () => {
    const dir = new FakeDirectoryHandle();
    const { opener } = fakeFallbackFileOpener();
    const sink = new FileSystemAccessSink(dir, opener, commitByCountOnly(1));

    const degraded = await sink.openFile("session.txt");
    await degraded.append(encode("a"));
    dir.files.get("session.txt")!.failNextWrite = true;
    await degraded.append(encode("b"));

    const healthy = await sink.openFile("audio.webm");
    await healthy.append(encode("whole recording"));
    await healthy.close();

    expect(sink.degraded).toBe(true);
    expect(decode(new Uint8Array(await (await sink.readFile("audio.webm")).arrayBuffer()))).toBe(
      "whole recording",
    );
  });

  it("readFile returns fallback-only bytes when the folder copy has become unreachable (handle gone) but the fallback holds everything written", async () => {
    const dir = new FakeDirectoryHandle();
    const { opener } = fakeFallbackFileOpener();
    const sink = new FileSystemAccessSink(dir, opener, commitByCountOnly(1));
    const file = await sink.openFile("session.txt");

    dir.files.get("session.txt")!.failNextWrite = true;
    await file.append(encode("only-in-fallback"));
    expect(sink.degraded).toBe(true);

    // Simulate the folder handle going away entirely (the file header's "handle
    // gone" degrade trigger) — `getFileHandle` without `{create:true}` now
    // NotFoundErrors for this name, so the folder source contributes nothing.
    dir.files.delete("session.txt");

    const result = await sink.readFile("session.txt");
    expect(decode(new Uint8Array(await result.arrayBuffer()))).toBe("only-in-fallback");
  });

  it("readFile still throws when neither the folder nor the fallback ever held that name", async () => {
    const dir = new FakeDirectoryHandle();
    const sink = new FileSystemAccessSink(dir, undefined, commitByCountOnly(8));
    await expect(sink.readFile("never-written.txt")).rejects.toThrow();
  });
});

describe("R7 edge case: revoked permission -> clean fallback, no data loss", () => {
  it('a genuine folder read failure (not "absent") still propagates rather than being swallowed as "try the fallback"', async () => {
    const dir = new FakeDirectoryHandle();
    const boom = new Error("permission revoked mid-read");
    dir.getFileHandle = async () => {
      throw boom;
    };
    const sink = new FileSystemAccessSink(dir, undefined, commitByCountOnly(8));

    await expect(sink.readFile("session.txt")).rejects.toBe(boom);
  });

  it("a failing periodic close() also degrades, replaying the whole uncommitted window to the fallback (no data loss)", async () => {
    const dir = new FakeDirectoryHandle();
    const { opener } = fakeFallbackFileOpener();
    // Window of 2: 'p1','p2' commit first (durable), then 'p3','p4' where the
    // commit close() throws — the whole uncommitted window must be recovered.
    const sink = new FileSystemAccessSink(dir, opener, commitByCountOnly(2));
    const file = await sink.openFile("session.txt");

    await file.append(encode("p1")); // window 1
    await file.append(encode("p2")); // window 1 -> commit (durable)
    const fakeFile = dir.files.get("session.txt")!;
    expect(decode(fakeFile.bytes)).toBe("p1p2");

    fakeFile.failNextClose = true; // the next window's commit close() will throw
    await file.append(encode("p3")); // window 2 write (uncommitted)
    await expect(file.append(encode("p4"))).resolves.toBeUndefined(); // triggers commit -> close throws -> degrade, never throws

    expect(sink.degraded).toBe(true);
    expect(decode(fakeFile.bytes)).toBe("p1p2"); // uncommitted window discarded from the real file

    const downloads = await sink.collectFallbackDownloads();
    const fallbackText = decode(new Uint8Array(await downloads.get("session.txt")!.arrayBuffer()));
    expect(fallbackText).toBe("p3p4"); // the uncommitted window survived, in the fallback
  });
});

describe("R7 edge case: revoked permission -> clean fallback, no data loss", () => {
  it("close() that fails to commit the final window degrades and preserves the uncommitted bytes via the fallback", async () => {
    const dir = new FakeDirectoryHandle();
    const { opener } = fakeFallbackFileOpener();
    const sink = new FileSystemAccessSink(dir, opener, commitByCountOnly(8));
    const file = await sink.openFile("session.txt");

    await file.append(encode("trailing")); // stays in the open window (1 < 8)
    const fakeFile = dir.files.get("session.txt")!;
    fakeFile.failNextClose = true;
    await expect(file.close()).resolves.toBeUndefined(); // final commit throws -> degrade, never throws

    expect(sink.degraded).toBe(true);
    const downloads = await sink.collectFallbackDownloads();
    expect(decode(new Uint8Array(await downloads.get("session.txt")!.arrayBuffer()))).toBe(
      "trailing",
    );
  });

  it("once degraded, further appends go straight to the fallback without retrying the live path", async () => {
    const dir = new FakeDirectoryHandle();
    const { opener } = fakeFallbackFileOpener();
    const sink = new FileSystemAccessSink(dir, opener, commitByCountOnly(1));
    const file = await sink.openFile("session.txt");
    const fakeFile = dir.files.get("session.txt")!;

    fakeFile.failNextWrite = true;
    await file.append(encode("trigger-degrade"));
    const writesAfterDegrade = fakeFile.writesLog.length;
    const createWritableAfterDegrade = fakeFile.createWritableCalls;

    await file.append(encode("more"));
    await file.append(encode("data"));

    expect(fakeFile.writesLog.length).toBe(writesAfterDegrade); // no further writes against the live file
    expect(fakeFile.createWritableCalls).toBe(createWritableAfterDegrade); // no further reopens either
  });
});

// ============================================================================
// FallbackSink itself: durable per-file storage + end-of-session download.
// Now backed by the SAME commit-window `SelfHealingAppendableFile` writer as
// the live-mirror (see fileSink.ts's header for why — `createSyncAccessHandle`
// is Worker-only, `FallbackSink` runs on the main thread) — so, exactly like
// the live-mirror's `bytes`/`getFile().size`, a file's committed content is
// only visible once its current window is committed (`close()`, or the
// count/age threshold). Production always `close()`s every writer before
// ever reading `collectDownloads()`/`collectFallbackDownloads()`
// (`RecordingCoordinator.stop()` awaits every writer's `close()` first — see
// that file), so these tests `close()` before asserting on collected bytes,
// matching the real call order rather than the old (pre-fix) sync-handle
// behavior where every write was immediately durable.
// ============================================================================

describe("FallbackSink (R7/AE1: internal crash-safe collection + end-of-session download)", () => {
  it("openFile is idempotent by name — repeated opens return the same appendable file", async () => {
    const { opener } = fakeFallbackFileOpener();
    const sink = new FallbackSink(opener);
    const a = await sink.openFile("session.txt");
    const b = await sink.openFile("session.txt");
    expect(a).toBe(b);
  });

  it("collectDownloads() returns every written (and closed) file as a Blob with the correct bytes", async () => {
    const { opener } = fakeFallbackFileOpener();
    const sink = new FallbackSink(opener);

    const txt = await sink.openFile("session.txt");
    await txt.append(encode("hello world"));
    await txt.close(); // commits the still-open window — see describe-block note

    const srt = await sink.openFile("session.srt");
    await srt.append(encode("1\n00:00:00,000 --> 00:00:01,000\nhi\n"));
    await srt.close();

    const downloads = await sink.collectDownloads();
    expect(decode(new Uint8Array(await downloads.get("session.txt")!.arrayBuffer()))).toBe(
      "hello world",
    );
    expect(decode(new Uint8Array(await downloads.get("session.srt")!.arrayBuffer()))).toContain(
      "hi",
    );
  });

  it("collectDownloads() is empty when nothing was ever written", async () => {
    const { opener } = fakeFallbackFileOpener();
    const sink = new FallbackSink(opener);
    expect((await sink.collectDownloads()).size).toBe(0);
  });
});

describe("FallbackSink (R7/AE1: internal crash-safe collection + end-of-session download)", () => {
  it("append writes durably through the reused commit-window writer (multiple chunks concatenate correctly, once closed)", async () => {
    const { opener, handles } = fakeFallbackFileOpener();
    const sink = new FallbackSink(opener);
    const file = await sink.openFile("audio.webm");

    await file.append(new Uint8Array([1, 2, 3]));
    await file.append(new Uint8Array([4, 5]));
    await file.close(); // commits the window — the OPFS-root fake file now holds both chunks

    const handle = handles.get("audio.webm")!;
    expect(Array.from(handle.bytes)).toEqual([1, 2, 3, 4, 5]);
  });

  it("holds ONE writable open across a commit window on the fallback too — the same O(n^2)-copy fix applies here", async () => {
    const { opener, handles } = fakeFallbackFileOpener();
    const sink = new FallbackSink(opener, commitByCountOnly(8));
    const file = await sink.openFile("session.txt");

    for (let i = 0; i < 7; i++) await file.append(encode("x")); // 7 < 8 -> all in one window
    const handle = handles.get("session.txt")!;
    expect(handle.createWritableCalls).toBe(1);

    await file.close();
    expect(decode(handle.bytes)).toBe("xxxxxxx");
  });
});

describe("FallbackSink (R7/AE1: internal crash-safe collection + end-of-session download)", () => {
  it("readFile hands back a committed file — the read-back the post-hoc pass uses instead of an in-memory copy", async () => {
    const { opener } = fakeFallbackFileOpener();
    const sink = new FallbackSink(opener);
    const file = await sink.openFile("audio.webm");
    await file.append(encode("recording"));
    await file.close();

    expect(decode(new Uint8Array(await (await sink.readFile("audio.webm")).arrayBuffer()))).toBe(
      "recording",
    );
  });

  it("a write failure on the fallback propagates to the caller — there is nowhere further to degrade to", async () => {
    const { opener, handles } = fakeFallbackFileOpener();
    const sink = new FallbackSink(opener);
    const file = await sink.openFile("session.txt");
    const handle = handles.get("session.txt")!;

    handle.failNextWrite = true;
    await expect(file.append(encode("boom"))).rejects.toThrow();
  });
});

describe("FallbackSink: default OPFS file opener", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("without an injected opener it opens each named file at the OPFS root, creating it if absent", async () => {
    const opfs = fakeOpfsRoot();
    stubOpfs(opfs.root);
    const sink = new FallbackSink();

    await sink.openFile("session.txt");

    expect(opfs.createRequests).toEqual([true]);
    expect([...opfs.files.keys()]).toEqual(["session.txt"]);
  });

  it("writes through the root's file and reads the committed bytes back", async () => {
    const opfs = fakeOpfsRoot();
    stubOpfs(opfs.root);
    const sink = new FallbackSink();
    const file = await sink.openFile("audio.webm");

    await file.append(new Uint8Array([7, 8, 9]));
    await file.close();

    expect(Array.from(opfs.bytesOf("audio.webm"))).toEqual([7, 8, 9]);
    const blob = await sink.readFile("audio.webm");
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(new Uint8Array([7, 8, 9]));
  });

  it("a file that already exists at the root seeds the append position instead of being overwritten", async () => {
    const opfs = fakeOpfsRoot(["session.txt"]);
    stubOpfs(opfs.root);
    const first = await new FallbackSink().openFile("session.txt");
    await first.append(encode("old"));
    await first.close();

    const second = await new FallbackSink().openFile("session.txt");
    await second.append(encode("new"));
    await second.close();

    expect(decode(opfs.bytesOf("session.txt"))).toBe("oldnew");
  });

  it("a sink opened through createFileSink() without dependencies uses the same OPFS root", async () => {
    const opfs = fakeOpfsRoot();
    stubOpfs(opfs.root);
    const sink = await createFileSink();

    await sink.openFile("session.srt");

    expect(sink.kind).toBe("fallback");
    expect([...opfs.files.keys()]).toEqual(["session.srt"]);
  });
});

// ============================================================================
// deleteFallbackArtifacts (S2, privacy hardening [F2]) — the in-app wipe's
// OPFS half. Real OPFS `removeEntry` behavior against the fixed
// `transkript*` names is this file's own documented Reality boundary (no OPFS
// in Node/Vitest, same as `defaultFallbackFileOpener`/`FallbackSink`'s real
// anchor point above) — the one thing every environment (including this test
// run, which has no OPFS) can prove is the quiet-resolve contract the plan
// requires: a wipe must never throw just because there was nothing to wipe.
// ============================================================================

describe("deleteFallbackArtifacts (S2, privacy hardening F2)", () => {
  it("resolves quietly when OPFS is unavailable", async () => {
    await expect(deleteFallbackArtifacts()).resolves.toBeUndefined();
  });
});

describe("deleteFallbackArtifacts: removing the fixed fallback names from the OPFS root", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const artifactNames = [
    "transkript.txt",
    "transkript.srt",
    "transkript.webm",
    "transkript-sprecher.txt",
    "transkript-sprecher.srt",
  ];

  it("removes every fixed artifact name and leaves unrelated entries alone", async () => {
    const opfs = fakeOpfsRoot([...artifactNames, "unrelated.bin"]);
    stubOpfs(opfs.root);

    await deleteFallbackArtifacts();

    expect([...opfs.files.keys()]).toEqual(["unrelated.bin"]);
    expect(opfs.removeAttempts).toEqual(artifactNames);
  });

  it("keeps going past names that are already absent and still resolves", async () => {
    const opfs = fakeOpfsRoot(["transkript.srt", "transkript-sprecher.srt"]);
    stubOpfs(opfs.root);

    await expect(deleteFallbackArtifacts()).resolves.toBeUndefined();

    expect(opfs.removeAttempts).toEqual(artifactNames);
    expect(opfs.files.size).toBe(0);
  });

  it("resolves quietly without deleting anything when the OPFS root cannot be opened", async () => {
    vi.stubGlobal("navigator", {
      storage: {
        getDirectory: async () => {
          throw new Error("OPFS root unavailable");
        },
      },
    });

    await expect(deleteFallbackArtifacts()).resolves.toBeUndefined();
  });
});

describe("FallbackSink and FileSystemAccessSink: fallback edge cases", () => {
  it("a failing final commit on the fallback propagates from close() — nowhere further to degrade to", async () => {
    const { opener, handles } = fakeFallbackFileOpener();
    const sink = new FallbackSink(opener);
    const file = await sink.openFile("session.txt");
    await file.append(encode("pending"));

    for (const handle of handles.values()) handle.failNextClose = true;

    await expect(file.close()).rejects.toThrow();
  });

  it("readFile rejects for a name this fallback session never opened, and does not create it", async () => {
    const { opener, handles } = fakeFallbackFileOpener();
    const sink = new FallbackSink(opener);

    await expect(sink.readFile("never-written.txt")).rejects.toThrow(/never-written\.txt/);

    expect(handles.size).toBe(0);
    expect(sink.hasFile("never-written.txt")).toBe(false);
  });

  it("collectFallbackDownloads() is empty and degraded is false when nothing ever degraded", async () => {
    const sink = new FileSystemAccessSink(
      new FakeDirectoryHandle(),
      fakeFallbackFileOpener().opener,
    );
    const file = await sink.openFile("session.txt");
    await file.append(encode("fine"));
    await file.close();

    expect(sink.degraded).toBe(false);
    expect((await sink.collectFallbackDownloads()).size).toBe(0);
  });
});
