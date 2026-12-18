import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Engine } from "./engine";
import { buildEngine, fakeTranscriptionApi } from "./engine.harness";

/** `Worker` is stubbed with a recording class; the real module worker cannot run here. */
class StubWorker {
  static instances: StubWorker[] = [];
  readonly addEventListener = vi.fn();
  readonly removeEventListener = vi.fn();
  readonly terminate = vi.fn();
  readonly postMessage = vi.fn();
  constructor(
    readonly url: URL,
    readonly options: WorkerOptions,
  ) {
    StubWorker.instances.push(this);
  }
}

describe("Engine default ports: teardown", () => {
  beforeEach(() => {
    StubWorker.instances = [];
    vi.stubGlobal("Worker", StubWorker);
    vi.stubGlobal("navigator", { gpu: {} });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("terminates both default workers on dispose", () => {
    const engine = new Engine();
    engine.diarizer();
    engine.dispose();

    expect(StubWorker.instances[0].terminate).toHaveBeenCalledTimes(1);
    expect(StubWorker.instances[1].terminate).toHaveBeenCalledTimes(1);
  });
});

describe("Engine default WebGPU probe (no injected hasWebGpu)", () => {
  const engineWithStubbedBrowser = (navigatorValue: unknown) => {
    vi.stubGlobal(
      "Worker",
      class {
        addEventListener() {}
        removeEventListener() {}
        terminate() {}
        postMessage() {}
      },
    );
    vi.stubGlobal("navigator", navigatorValue);
    return new Engine();
  };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("starts downloading when navigator.gpu exists", () => {
    const engine = engineWithStubbedBrowser({ gpu: {} });
    engine.load();
    expect(engine.getSnapshot().status).toBe("downloading");
  });

  it("fails with the WebGPU message when navigator has no gpu", () => {
    const engine = engineWithStubbedBrowser({});
    engine.load();
    expect(engine.getSnapshot().status).toBe("failed");
    expect(engine.getSnapshot().error).toMatch(/WebGPU/);
  });

  it("fails with the WebGPU message when there is no navigator at all", () => {
    const engine = engineWithStubbedBrowser(undefined);
    engine.load();
    expect(engine.getSnapshot().status).toBe("failed");
    expect(engine.getSnapshot().error).toMatch(/WebGPU/);
  });
});

describe("Engine load(): a settlement after the stall watchdog already failed it", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("a late resolve neither revives the engine nor starts the diarization prefetch", async () => {
    const transcriptionApi = fakeTranscriptionApi();
    let resolveInit: (() => void) | undefined;
    transcriptionApi.initialize.mockImplementation(
      () => new Promise<void>((r) => (resolveInit = () => r())),
    );
    const { engine, diarizationApi } = buildEngine({ transcriptionApi });

    engine.load();
    vi.advanceTimersByTime(180_000);
    const stalled = engine.getSnapshot();
    expect(stalled.status).toBe("failed");

    resolveInit?.();
    await vi.advanceTimersByTimeAsync(0);

    expect(engine.getSnapshot()).toBe(stalled);
    expect(diarizationApi.initialize).not.toHaveBeenCalled();
  });

  it("a late rejection does not overwrite the stall message", async () => {
    const transcriptionApi = fakeTranscriptionApi();
    let rejectInit: ((error: Error) => void) | undefined;
    transcriptionApi.initialize.mockImplementation(
      () => new Promise<void>((_, r) => (rejectInit = r)),
    );
    const { engine } = buildEngine({ transcriptionApi });

    engine.load();
    vi.advanceTimersByTime(180_000);
    const stalled = engine.getSnapshot();

    rejectInit?.(new Error("too late"));
    await vi.advanceTimersByTimeAsync(0);

    expect(engine.getSnapshot()).toBe(stalled);
    expect(stalled.error).not.toContain("too late");
  });
});

describe("Engine: rejections that are not Error instances", () => {
  it("load() publishes a non-Error rejection of initialize as its string form", async () => {
    const transcriptionApi = fakeTranscriptionApi();
    transcriptionApi.initialize.mockRejectedValueOnce("plain failure");
    const { engine } = buildEngine({ transcriptionApi });

    engine.load();
    await Promise.resolve();
    await Promise.resolve();

    expect(engine.getSnapshot()).toEqual({ status: "failed", progress: 0, error: "plain failure" });
  });

  it("startLive() publishes a non-Error rejection of start as its string form", async () => {
    const transcriptionApi = fakeTranscriptionApi();
    transcriptionApi.start.mockRejectedValueOnce("plain failure");
    const { engine } = buildEngine({ transcriptionApi });

    engine.startLive("de");
    await Promise.resolve();
    await Promise.resolve();

    expect(engine.getSnapshot()).toEqual({ status: "failed", progress: 0, error: "plain failure" });
  });
});
