import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { FileSystemAccessSink } from "./fileSink";
import {
  commitByCountOnly,
  decode,
  encode,
  FakeDirectoryHandle,
  fakeFallbackFileOpener,
} from "./fileSink.harness";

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
  // Fix A2: after a mid-session degrade the folder copy lacks the tail and the fallback lacks the
  // head, so the read-back must concatenate folder-then-fallback, not prefer one source.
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
