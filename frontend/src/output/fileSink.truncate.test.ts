import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { FallbackSink, FileSystemAccessSink } from "./fileSink";
import {
  commitByCountOnly,
  decode,
  encode,
  FakeDirectoryHandle,
  fakeFallbackFileOpener,
} from "./fileSink.harness";

// Fix A1: a fixed output name is not per-session-unique, so a second recording must truncate,
// not concatenate onto the previous one (fatal for `.webm`: only the first document is demuxed).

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
    const sinkA = new FileSystemAccessSink(dir, undefined, commitByCountOnly(8));
    const fileA = await sinkA.openFile("transkript.webm");
    await fileA.append(encode("meeting-A-bytes"));
    await fileA.close();
    expect(decode(dir.files.get("transkript.webm")!.bytes)).toBe("meeting-A-bytes");

    const sinkB = new FileSystemAccessSink(dir, undefined, commitByCountOnly(8));
    const fileB = await sinkB.openFile("transkript.webm", { truncate: true });
    await fileB.append(encode("meeting-B-bytes"));
    await fileB.close();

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

    const sinkB = new FallbackSink(opener);
    const fileB = await sinkB.openFile("transkript.webm", { truncate: true });
    await fileB.append(encode("meeting-B-bytes"));
    await fileB.close();

    expect(decode(handles.get("transkript.webm")!.bytes)).toBe("meeting-B-bytes");
  });

  // A truncating reopen must close and replace the cached writer, or the one-shot speaker export
  // ("Neu erkennen") would keep appending.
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

  // The degrade path must never truncate a replay: a second degrade of the same name in one sink
  // instance would discard bytes the first degrade already wrote.
  it("a second degrade of the same name in the SAME sink instance appends — never truncates its own earlier replay", async () => {
    const dir = new FakeDirectoryHandle();
    const { opener } = fakeFallbackFileOpener();
    const sink = new FileSystemAccessSink(dir, opener, commitByCountOnly(1));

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
  // Finding #5: a second recording degrading onto the same fixed OPFS name must replace the
  // first recording's fallback bytes, not append behind them.
  it("(#5) a new recording (a fresh sink instance) that degrades onto a previously-degraded name truncates, not appends", async () => {
    const { opener } = fakeFallbackFileOpener(); // shared OPFS-root opener, as real OPFS is across recordings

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
    expect(decode(new Uint8Array(await downloads.get("session.txt")!.arrayBuffer()))).toBe(
      "recording-two",
    );
  });
});
