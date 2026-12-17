import type { FileSink } from "../output/fileSink";
import type { PostHocRunDeps, PostHocRunResult } from "./postHocRun";
import type { AnnotationState, SessionControllerDeps } from "./sessionController";
import { deferred, makeController } from "./sessionController.harness";

// --- The speaker pass and its run token (#7) -----------------------------

/**
 * The `-sprecher.*` export target. A real `writeSpeakerTranscripts` runs
 * against this — it is not mocked, so "the stale pass wrote nothing" is
 * asserted where the files would actually land, and `block()` holds a write
 * open the way a long transcript does on a real disk.
 */
export function fakeWritableSink(): {
  sink: FileSink;
  opened: string[];
  block: () => () => void;
  /** The last write's full text per opened name — a fresh entry replaces the previous one, the same way a real truncating re-open does. Lets a test assert a rewrite REPLACED content rather than appending onto it. */
  contents: Map<string, string>;
} {
  const opened: string[] = [];
  const contents = new Map<string, string>();
  let gate: Promise<void> | null = null;
  return {
    opened,
    contents,
    block() {
      const held = deferred();
      gate = held.promise;
      return () => held.resolve();
    },
    sink: {
      kind: "live-mirror",
      name: "Testordner",
      openFile: async (name: string) => {
        opened.push(name);
        if (gate) await gate;
        const chunks: Uint8Array[] = [];
        return {
          append: async (data: Uint8Array) => {
            chunks.push(data);
            contents.set(
              name,
              new TextDecoder().decode(data instanceof Uint8Array ? concatChunks(chunks) : data),
            );
          },
          close: async () => {},
        };
      },
      readFile: () => {
        throw new Error("not used by this suite");
      },
    } as unknown as FileSink,
  };
}

/** A sink whose `openFile` always rejects — for driving `writeSpeakerTranscripts` into its own failure path. */
export function fakeFailingSink(): FileSink {
  return {
    kind: "live-mirror",
    name: "Testordner",
    openFile: async () => {
      throw new Error("disk full");
    },
    readFile: () => {
      throw new Error("not used by this suite");
    },
  } as unknown as FileSink;
}

function concatChunks(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** A finished live recording with something transcribed and its audio parked — the state «Sprecher erkennen» ("identify speakers") is offered from. */
export async function reachParkedAudio(overrides: Partial<SessionControllerDeps> = {}) {
  const harness = makeController(overrides);
  harness.coordinator.readRecordedAudioImpl = async () => new Blob(["recorded"]);
  await harness.controller.start({ mode: "record", language: "de", startable: true });
  harness.transcriptStore.append({ text: "Hallo Welt", startMs: 0, endMs: 900 });
  await harness.controller.stop();
  return harness;
}

export const PASS_WITH_TIMELINE: PostHocRunResult = {
  rangeCount: 1,
  timeline: [{ speaker: 0, startMs: 0, endMs: 900 }],
  emptyRanges: 0,
  failedRanges: 0,
};

// --- Ticket 27: phase preconditions, Annotation progress, start exits ------
//
// Characterisation of the branches the suite above left unpinned. Every
// expectation reads what `SessionController` does today through its public
// methods, snapshots and the fake ports; where today's behaviour looks wrong
// the test pins it anyway and says so.

export const START_RECORD = { mode: "record", language: "de", startable: true } as const;
export const START_MEETING = { mode: "meeting", language: "de", startable: true } as const;

export function passWith(overrides: Partial<PostHocRunResult> = {}): PostHocRunResult {
  return { rangeCount: 0, timeline: null, emptyRanges: 0, failedRanges: 0, ...overrides };
}

/** A transcribing pass, as an import's real one is: one segment lands before it resolves. */
export function transcribingPass(
  pass: PostHocRunResult,
  body?: (deps: PostHocRunDeps) => Promise<void>,
) {
  return async (_blob: Blob, deps: PostHocRunDeps): Promise<PostHocRunResult> => {
    deps.onSegment?.({ text: "Hallo Welt", startMs: 0, endMs: 900 });
    await body?.(deps);
    return pass;
  };
}

/** Like `reachParkedAudio`, but the pass body can read the controller's annotation while it runs. */
export async function reachParkedAudioWithPass(
  body: (deps: PostHocRunDeps, annotation: () => AnnotationState) => Promise<PostHocRunResult>,
) {
  const reader = { read: (): AnnotationState => ({}) as AnnotationState };
  const harness = await reachParkedAudio({
    runPass: (_blob, deps) => body(deps, () => reader.read()),
  });
  reader.read = () => harness.controller.getSnapshot().annotation;
  return harness;
}

export async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

export const TWO_SPEAKERS: PostHocRunResult = passWith({
  rangeCount: 1,
  timeline: [
    { speaker: 0, startMs: 0, endMs: 900 },
    { speaker: 1, startMs: 900, endMs: 1800 },
  ],
});
