import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionStore } from "../storage/sessionStore";
import { RecordingCoordinator } from "./recordingCoordinator";
import {
  FakeSink,
  fakeRecorder,
  makeHarness,
  nextDbName,
  now,
  openedFile,
  resetClock,
} from "./recordingCoordinator.harness";

beforeEach(() => {
  resetClock();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("RecordingCoordinator custom baseName", () => {
  it("names the output files after the baseName and reads the recording back from it", async () => {
    const sink = new FakeSink();
    const recorder = fakeRecorder();
    const coordinator = new RecordingCoordinator({
      createSink: async () => sink,
      sessionStore: new SessionStore({ dbName: nextDbName() }),
      baseName: "mitschrift",
      setIntervalImpl: () => 1,
      clearIntervalImpl: () => {},
    });
    await coordinator.start(recorder.start);
    recorder.emit(new Blob(["klang"]));
    await new Promise((resolve) => setTimeout(resolve, 0));
    await coordinator.stop();

    expect([...sink.files.keys()].sort()).toEqual([
      "mitschrift.srt",
      "mitschrift.txt",
      "mitschrift.webm",
    ]);
    const audio = await coordinator.readRecordedAudio();
    expect(await audio?.text()).toBe("klang");
  });
});

describe("RecordingCoordinator with only the required deps", () => {
  it("falls back to Date.now, crypto.randomUUID, a 15 s window interval and runs without a wake lock", async () => {
    const stored = { handler: null as (() => void) | null, ms: 0, cleared: null as number | null };
    vi.stubGlobal("window", {
      setInterval: (handler: () => void, ms: number) => {
        stored.handler = handler;
        stored.ms = ms;
        return 42;
      },
      clearInterval: (id: number) => {
        stored.cleared = id;
      },
    });
    vi.spyOn(Date, "now").mockReturnValue(7777);
    const uuid = "11111111-2222-3333-4444-555555555555";
    vi.spyOn(crypto, "randomUUID").mockReturnValue(uuid);
    try {
      const store = new SessionStore({ dbName: nextDbName() });
      const heartbeat = vi.spyOn(store, "heartbeat");
      const coordinator = new RecordingCoordinator({
        createSink: async () => new FakeSink(),
        sessionStore: store,
      });

      await coordinator.start(() => null);
      expect(coordinator.sessionId).toBe(uuid);
      expect((await store.getSession(uuid))?.createdAt).toBe(7777);
      expect(stored.ms).toBe(15_000);

      stored.handler?.();
      expect(heartbeat).toHaveBeenCalledWith(uuid, 7777);

      await coordinator.stop();
      expect(stored.cleared).toBe(42);
      expect(coordinator.phase).toBe("stopped");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("RecordingCoordinator without a persistence-failure handler", () => {
  it("carries on silently when audio, transcript, close and flush all fail", async () => {
    const sink = new FakeSink();
    const store = new SessionStore({ dbName: nextDbName() });
    const recorder = fakeRecorder();
    const coordinator = new RecordingCoordinator({
      createSink: async () => sink,
      sessionStore: store,
      wakeLock: null,
      setIntervalImpl: () => 1,
      clearIntervalImpl: () => {},
    });
    await coordinator.start(recorder.start);

    const boom = new Error("disk refused");
    openedFile(sink, "transkript.webm").append = async () => {
      throw boom;
    };
    recorder.emit(new Blob(["audio"]));
    await new Promise((resolve) => setTimeout(resolve, 0));

    openedFile(sink, "transkript.txt").append = async () => {
      throw boom;
    };
    await expect(coordinator.handleFinal({ text: "x", startMs: 0, endMs: 1 })).rejects.toBe(boom);

    openedFile(sink, "transkript.srt").failCloseWith = boom;
    store.flush = async () => {
      throw boom;
    };
    await expect(coordinator.stop()).resolves.toBeUndefined();
    expect(coordinator.phase).toBe("stopped");
  });
});

describe("RecordingCoordinator re-entrancy", () => {
  it("ignores a second start() while a recording is active", async () => {
    const h = makeHarness();
    await h.coordinator.start(h.recorder.start);
    await h.coordinator.start(h.recorder.start);

    expect(h.createSink).toHaveBeenCalledTimes(1);
    expect(h.heartbeats).toHaveLength(1);
    expect(h.coordinator.sessionId).toBe("sess-0");
    expect(h.coordinator.phase).toBe("active");
  });

  it("does nothing on stop() when no recording was ever started", async () => {
    const h = makeHarness();
    await expect(h.coordinator.stop()).resolves.toBeUndefined();

    expect(h.coordinator.phase).toBe("idle");
    expect(h.wake.provider.request).not.toHaveBeenCalled();
    expect(await h.coordinator.readRecordedAudio()).toBeNull();
    expect(h.persistenceFailures).toEqual([]);
  });

  it("refuses start() and drops finals while a stop() is still closing the files", async () => {
    const h = makeHarness();
    await h.coordinator.start(h.recorder.start);
    const txt = openedFile(h.sink, "transkript.txt");
    let releaseClose!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    const realClose = txt.close.bind(txt);
    txt.close = async () => {
      await gate;
      return realClose();
    };

    const stopping = h.coordinator.stop();
    await Promise.resolve();
    expect(h.coordinator.phase).toBe("stopping");
    await h.coordinator.start(h.recorder.start);
    await h.coordinator.handleFinal({ text: "TOO LATE", startMs: 0, endMs: 1 });
    expect(h.createSink).toHaveBeenCalledTimes(1);
    expect(h.coordinator.phase).toBe("stopping");

    releaseClose();
    await stopping;
    expect(h.coordinator.phase).toBe("stopped");
    expect(await h.store.listSegments("sess-0")).toEqual([]);
  });
});

describe("RecordingCoordinator session leftovers", () => {
  it("starts a fresh session after stop: new id, seq restarts, and the old recording is no longer read back", async () => {
    const sinks: FakeSink[] = [];
    const h = makeHarness({
      createSink: async () => {
        const next = new FakeSink();
        sinks.push(next);
        return next;
      },
    });
    await h.coordinator.start(h.recorder.start);
    await h.coordinator.handleFinal({ text: "ERSTE", startMs: 0, endMs: 1 });
    await h.coordinator.stop();

    await h.coordinator.start(() => null); // transcript-only second recording
    await h.coordinator.handleFinal({ text: "ZWEITE", startMs: 0, endMs: 1 });
    await h.coordinator.stop();
    await h.store.flush(now());

    expect(h.coordinator.sink).toBe(sinks[1]);
    expect(await h.coordinator.readRecordedAudio()).toBeNull();
    const first = await h.store.listSegments("sess-0");
    const second = await h.store.listSegments("sess-1");
    expect(first.map((s) => [s.seq, s.text])).toEqual([[1, "ERSTE"]]);
    expect(second.map((s) => [s.seq, s.text])).toEqual([[1, "ZWEITE"]]);
  });
});

describe("RecordingCoordinator.start: rollback after the recorder began", () => {
  it("stops the recorder, closes the opened files and clears the session id when creating the Session Record fails", async () => {
    const h = makeHarness();
    vi.spyOn(h.store, "createSession").mockRejectedValueOnce(new Error("IndexedDB unavailable"));

    await expect(h.coordinator.start(h.recorder.start)).rejects.toThrow("IndexedDB unavailable");

    expect(h.coordinator.phase).toBe("idle");
    expect(h.recorder.handle.stopped).toBe(true);
    expect(h.coordinator.sessionId).toBeNull();
    for (const name of ["transkript.txt", "transkript.srt", "transkript.webm"]) {
      expect(openedFile(h.sink, name).closed).toBe(true);
    }
    expect(h.heartbeats).toHaveLength(0);
    expect(h.wake.provider.request).not.toHaveBeenCalled();
  });

  it("stops the recorder when the audio file cannot be opened", async () => {
    const h = makeHarness();
    const openFile = h.sink.openFile.bind(h.sink);
    vi.spyOn(h.sink, "openFile").mockImplementation(async (name, options) => {
      if (name.endsWith(".webm")) throw new Error("disk full");
      return openFile(name, options);
    });

    await expect(h.coordinator.start(h.recorder.start)).rejects.toThrow("disk full");

    expect(h.coordinator.phase).toBe("idle");
    expect(h.recorder.handle.stopped).toBe(true);
    expect(h.coordinator.sessionId).toBeNull();
    expect(openedFile(h.sink, "transkript.txt").closed).toBe(true);
    expect(openedFile(h.sink, "transkript.srt").closed).toBe(true);
  });
});

describe("RecordingCoordinator.start: rollback order and its own failures", () => {
  it("stops the recorder before it closes the files", async () => {
    const h = makeHarness();
    vi.spyOn(h.store, "createSession").mockRejectedValueOnce(new Error("IndexedDB unavailable"));
    const names = ["transkript.txt", "transkript.srt", "transkript.webm"];
    let closedAtStop: boolean[] = [];
    vi.spyOn(h.recorder.handle, "stop").mockImplementation(() => {
      closedAtStop = names.map((name) => openedFile(h.sink, name).closed);
    });

    await expect(h.coordinator.start(h.recorder.start)).rejects.toThrow("IndexedDB unavailable");

    expect(closedAtStop).toEqual([false, false, false]);
    expect(names.map((name) => openedFile(h.sink, name).closed)).toEqual([true, true, true]);
  });

  it("rejects with the start failure, not with a failure of the rollback itself", async () => {
    const h = makeHarness();
    vi.spyOn(h.store, "createSession").mockImplementationOnce(async () => {
      openedFile(h.sink, "transkript.webm").failCloseWith = new Error("close refused");
      throw new Error("IndexedDB unavailable");
    });

    await expect(h.coordinator.start(h.recorder.start)).rejects.toThrow("IndexedDB unavailable");

    expect(h.coordinator.phase).toBe("idle");
    expect(h.recorder.handle.stopped).toBe(true);
    expect(openedFile(h.sink, "transkript.srt").closed).toBe(true);
    expect(openedFile(h.sink, "transkript.txt").closed).toBe(true);
  });

  it("starts a fresh Recording Session on the retry", async () => {
    const h = makeHarness();
    vi.spyOn(h.store, "createSession").mockRejectedValueOnce(new Error("IndexedDB unavailable"));
    await expect(h.coordinator.start(h.recorder.start)).rejects.toThrow("IndexedDB unavailable");

    await expect(h.coordinator.start(h.recorder.start)).resolves.toBeUndefined();

    expect(h.coordinator.phase).toBe("active");
    expect(h.coordinator.sessionId).toBe("sess-1");
  });
});
