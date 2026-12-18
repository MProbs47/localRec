import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createFileSink,
  deleteFallbackArtifacts,
  FallbackSink,
  FileSystemAccessSink,
} from "./fileSink";
import {
  commitByCountOnly,
  decode,
  encode,
  FakeDirectoryHandle,
  FakeFileHandle,
  fakeFallbackFileOpener,
} from "./fileSink.harness";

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
    // The real directory handle's async listings; a snapshot, so a removal while listing is safe.
    async *keys() {
      yield* [...files.keys()];
    },
    async *entries() {
      yield* [...files.entries()];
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

  it("keeps going past a removal that fails and still resolves", async () => {
    const opfs = fakeOpfsRoot(artifactNames);
    const removeEntry = opfs.root.removeEntry;
    opfs.root.removeEntry = async (name: string) => {
      if (name === "transkript.srt") throw new Error("gone already");
      return removeEntry(name);
    };
    stubOpfs(opfs.root);

    await expect(deleteFallbackArtifacts()).resolves.toBeUndefined();

    expect([...opfs.files.keys()]).toEqual(["transkript.srt"]);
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

describe("deleteFallbackArtifacts: every Run's files, whatever minute it started", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("removes the files of every Run, speaker files included, and leaves unrelated entries alone", async () => {
    const runs = ["transkript-2026-12-18-1430", "transkript-2026-12-18-1431"];
    const runFiles = runs.flatMap((base) =>
      [".txt", ".srt", ".webm", "-sprecher.txt", "-sprecher.srt"].map((ext) => base + ext),
    );
    const opfs = fakeOpfsRoot([...runFiles, "unrelated.bin"]);
    stubOpfs(opfs.root);

    await deleteFallbackArtifacts();

    expect([...opfs.files.keys()]).toEqual(["unrelated.bin"]);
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
