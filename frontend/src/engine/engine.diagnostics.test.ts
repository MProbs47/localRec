// Reality boundary: no real Worker runs under Vitest. Each worker is a fake
// `WorkerLike` whose raw `message` listeners the test drives directly, the
// same way `engine.test.ts` simulates the transcription worker's `final`
// blocks. Whether a real worker delivers these messages is the owner's
// browser check.
import { describe, expect, it, vi } from "vitest";
import { createDiagnosticsJournal } from "../diagnostics/journal";
import { Engine, type EngineDeps, type WorkerLike } from "./engine";

function fakeWorker(): WorkerLike & { post: (data: unknown) => void } {
  const listeners = new Map<string, Set<(event: MessageEvent) => void>>();
  return {
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)?.add(listener);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
    terminate: vi.fn(),
    post(data) {
      for (const listener of listeners.get("message") ?? []) listener({ data } as MessageEvent);
    },
  };
}

function buildEngine() {
  const journal = createDiagnosticsJournal({ now: () => 0 });
  const transcriptionWorker = fakeWorker();
  const diarizationWorker = fakeWorker();
  const deps: EngineDeps = {
    createTranscriptionWorker: () => transcriptionWorker,
    wrapTranscriptionApi: () =>
      ({}) as unknown as ReturnType<NonNullable<EngineDeps["wrapTranscriptionApi"]>>,
    createDiarizationWorker: () => diarizationWorker,
    wrapDiarizationApi: () =>
      ({}) as unknown as ReturnType<NonNullable<EngineDeps["wrapDiarizationApi"]>>,
    hasWebGpu: () => true,
    journal,
  };
  return { engine: new Engine(deps), journal, transcriptionWorker, diarizationWorker };
}

describe("Engine: diagnostic messages from the transcription worker", () => {
  it("appends a posted diagnostic to the journal, stamped on receipt", () => {
    const { journal, transcriptionWorker } = buildEngine();

    transcriptionWorker.post({ type: "diagnostic", code: "LIVE_WINDOW_SKIPPED", detail: "boom" });

    expect(journal.entries()).toEqual([
      { code: "LIVE_WINDOW_SKIPPED", detail: "boom", offsetMs: 0 },
    ]);
  });

  it("ignores a diagnostic whose detail is not a string", () => {
    const { journal, transcriptionWorker } = buildEngine();

    transcriptionWorker.post({ type: "diagnostic", code: "LIVE_WINDOW_SKIPPED", detail: 42 });
    transcriptionWorker.post({ type: "diagnostic", code: "LIVE_WINDOW_SKIPPED" });

    expect(journal.entries()).toEqual([]);
  });
});

describe("Engine: diagnostic messages from the diarization worker", () => {
  it("appends a posted diagnostic to the journal once the worker exists", () => {
    const { engine, journal, diarizationWorker } = buildEngine();
    engine.diarizer();

    diarizationWorker.post({
      type: "diagnostic",
      code: "SPEAKER_PASS_STATS",
      detail: "segments=3 reliable=3",
    });

    expect(journal.entries()).toEqual([
      { code: "SPEAKER_PASS_STATS", detail: "segments=3 reliable=3", offsetMs: 0 },
    ]);
  });
});

describe("Engine: raw messages the diarization worker channel must not journal", () => {
  it("ignores a message that is not a diagnostic", () => {
    const { engine, journal, diarizationWorker } = buildEngine();
    engine.diarizer();

    // Carries a valid code and string detail so only the `type` check can reject it.
    diarizationWorker.post({
      id: "1",
      type: "RETURN",
      value: 1,
      code: "SPEAKER_PASS_STATS",
      detail: "x",
    });

    expect(journal.entries()).toEqual([]);
  });

  it("ignores a diagnostic whose detail is not a string", () => {
    const { engine, journal, diarizationWorker } = buildEngine();
    engine.diarizer();

    diarizationWorker.post({ type: "diagnostic", code: "SPEAKER_PASS_STATS", detail: 42 });

    expect(journal.entries()).toEqual([]);
  });
});
