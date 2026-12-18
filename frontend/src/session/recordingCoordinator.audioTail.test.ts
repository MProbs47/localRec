/** #79: `stop()` waits for the recorder's last chunk, and the `.webm` holds every chunk in arrival order. */
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import { makeHarness, openedFile, resetClock } from "./recordingCoordinator.harness";

const WEBM = "transkript-2026-12-18-1430.webm";

beforeEach(() => {
  resetClock();
});

async function recordedText(h: ReturnType<typeof makeHarness>): Promise<string | undefined> {
  return (await h.coordinator.readRecordedAudio())?.text();
}

describe("RecordingCoordinator.stop keeps the audio tail (#79)", () => {
  it("writes the final chunk a recorder delivers after stop() into the Run's audio file", async () => {
    const h = makeHarness();
    await h.coordinator.start(h.recorder.start);
    h.recorder.emit(new Blob(["early-"]));
    await new Promise((resolve) => setTimeout(resolve, 0));
    h.recorder.queueFinalChunk(new Blob(["tail"]));

    await h.coordinator.stop();

    expect(await recordedText(h)).toBe("early-tail");
    expect(h.persistenceFailures).toEqual([]);
  });

  it("loses nothing when stop() follows emit() with no wait", async () => {
    const h = makeHarness();
    await h.coordinator.start(h.recorder.start);

    h.recorder.emit(new Blob(["only-chunk"]));
    await h.coordinator.stop();

    expect(await recordedText(h)).toBe("only-chunk");
    expect(h.persistenceFailures).toEqual([]);
  });
});

describe("RecordingCoordinator audio writes: order and a silent recorder (#79)", () => {
  it("writes chunks in arrival order even when an earlier write is slower than a later one", async () => {
    const h = makeHarness();
    await h.coordinator.start(h.recorder.start);
    const webm = openedFile(h.sink, WEBM);
    const append = webm.append.bind(webm);
    let first = true;
    webm.append = async (data: Uint8Array) => {
      if (first) {
        first = false;
        await new Promise((resolve) => setTimeout(resolve, 20)); // a slow disk on the first write
      }
      return append(data);
    };

    h.recorder.emit(new Blob(["one-"]));
    h.recorder.emit(new Blob(["two"]));
    await new Promise((resolve) => setTimeout(resolve, 50));
    await h.coordinator.stop();

    expect(await recordedText(h)).toBe("one-two");
  });

  it("still stops when the recorder never delivers a final chunk nor signals its end", async () => {
    const h = makeHarness();
    await h.coordinator.start(h.recorder.start);
    h.recorder.emit(new Blob(["kept"]));
    await new Promise((resolve) => setTimeout(resolve, 0));
    h.recorder.goSilentAfterStop();

    await h.coordinator.stop();

    expect(h.coordinator.phase).toBe("stopped");
    expect(await recordedText(h)).toBe("kept");
  });
});
