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
  FallbackSink,
  type FileSystemAccessEnvLike,
  FileSystemAccessSink,
  hasFileSystemAccess,
} from "./fileSink";
import {
  commitByCountOnly,
  decode,
  encode,
  FakeDirectoryHandle,
  FakeFileHandle,
  fakeFallbackFileOpener,
} from "./fileSink.harness";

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
