// Fakes for `liveCapture.test.ts`, moved out unchanged so the test file stays under the length limit.
// Reality boundary: see the head of `liveCapture.test.ts`.
import { vi } from "vitest";
import {
  LiveCapture,
  type LiveCaptureAudioContextLike,
  type LiveCaptureDeps,
  type MicMonitorNodeLike,
  type WorkletMessage,
  type WorkletNodeLike,
} from "./liveCapture";
import type {
  AudioNodeLike,
  MediaStreamAudioDestinationNodeLike,
  MediaStreamAudioSourceNodeLike,
} from "./mixStreams";

/**
 * A `MediaStreamTrack` as far as `LiveCapture` touches it. Like the real one, `stop()` ends the track
 * silently (no `ended` event); only an end the app did not ask for, `end()`, fires `ended`.
 */
export class FakeTrack extends EventTarget {
  stopped = false;
  readyState: MediaStreamTrackState = "live";
  onended: ((event: Event) => void) | null = null;
  stop(): void {
    this.stopped = true;
    this.readyState = "ended";
  }
  /** Test helper: the browser ends the track (sharing stopped, device unplugged, permission revoked). */
  end(): void {
    this.readyState = "ended";
    const event = new Event("ended");
    this.onended?.(event);
    this.dispatchEvent(event);
  }
}

/** A minimal fake `MediaStream` — one track, stoppable, identifiable in assertions. */
export function fakeStream(id: string): { stream: MediaStream; track: FakeTrack } {
  const track = new FakeTrack();
  const stream = { id, getTracks: () => [track] } as unknown as MediaStream;
  return { stream, track };
}

class FakeSourceNode implements MediaStreamAudioSourceNodeLike {
  readonly sourceStream: MediaStream;
  connectedTo: AudioNodeLike[] = [];
  disconnected = false;
  constructor(sourceStream: MediaStream) {
    this.sourceStream = sourceStream;
  }
  connect(node: AudioNodeLike): void {
    this.connectedTo.push(node);
  }
  disconnect(): void {
    this.disconnected = true;
  }
}

class FakeDestinationNode implements MediaStreamAudioDestinationNodeLike {
  readonly stream: MediaStream;
  constructor(stream: MediaStream) {
    this.stream = stream;
  }
  connect(): void {
    // never called on the destination node itself in this graph
  }
}

class FakeWorkletNode implements WorkletNodeLike {
  portClosed = false;
  disconnected = false;
  readonly port: WorkletNodeLike["port"];

  constructor() {
    this.port = {
      onmessage: null,
      close: () => {
        this.portClosed = true;
      },
    };
  }
  connect(): void {
    // never called on the worklet node itself in this graph
  }
  disconnect(): void {
    this.disconnected = true;
  }
  /** Test helper: simulates the worklet posting a `{pcm, rms}` message. */
  post(message: WorkletMessage): void {
    this.port.onmessage?.({ data: message } as MessageEvent<WorkletMessage>);
  }
}

/**
 * The mic-only tap (`mixStreams.ts`'s `MicMonitorNode`). `samples` is what
 * the watch will read — a test sets it to silence or to signal and drives
 * the interval by hand.
 */
class FakeMicMonitor implements MicMonitorNodeLike {
  readonly fftSize = 4;
  samples = new Float32Array(4); // all zeros = a dead microphone
  disconnected = false;
  getFloatTimeDomainData(array: Float32Array): void {
    array.set(this.samples.subarray(0, array.length));
  }
  connect(): void {
    // nothing is routed onward from a monitor — it is a pure tap
  }
  disconnect(): void {
    this.disconnected = true;
  }
}

class FakeAudioContext implements LiveCaptureAudioContextLike {
  createdSources: FakeSourceNode[] = [];
  destinationStream = { id: "dest-stream" } as unknown as MediaStream;
  lastDest: FakeDestinationNode | null = null;
  lastAnalyser: FakeMicMonitor | null = null;
  closed = false;
  addModule = vi.fn(async (_moduleUrl: string) => {});
  audioWorklet = { addModule: (url: string) => this.addModule(url) };

  createAnalyser(): MicMonitorNodeLike {
    this.lastAnalyser = new FakeMicMonitor();
    return this.lastAnalyser;
  }

  createMediaStreamSource(stream: MediaStream): MediaStreamAudioSourceNodeLike {
    const node = new FakeSourceNode(stream);
    this.createdSources.push(node);
    return node;
  }
  createMediaStreamDestination(): MediaStreamAudioDestinationNodeLike {
    this.lastDest = new FakeDestinationNode(this.destinationStream);
    return this.lastDest;
  }
  async close(): Promise<void> {
    this.closed = true;
  }
}

/** Builds an injectable `LiveCaptureDeps` over fresh fakes, plus handles to drive/inspect them. */
export function makeHarness(overrides: Partial<LiveCaptureDeps> = {}) {
  const ctx = new FakeAudioContext();
  const worklet = new FakeWorkletNode();
  const intervalHandlers: Array<() => void> = [];
  const clearedIds: number[] = [];

  const deps: LiveCaptureDeps = {
    createAudioContext: () => ctx,
    loadWorkletModule: (c) => c.audioWorklet.addModule("worklet-processor.js"),
    createWorkletNode: () => worklet,
    setIntervalImpl: (handler) => {
      intervalHandlers.push(handler);
      return intervalHandlers.length; // 1-based fake id
    },
    clearIntervalImpl: (id) => {
      clearedIds.push(id);
    },
    ...overrides,
  };

  return { ctx, worklet, intervalHandlers, clearedIds, deps, capture: new LiveCapture(deps) };
}

/** A harness with a hand-driven clock, so the 8s grace window costs no real time. */
export function micWatchHarness() {
  let clock = 0;
  const harness = makeHarness({ now: () => clock });
  return { ...harness, advance: (ms: number) => (clock += ms) };
}
