// Structural types: no AudioContext or AudioWorkletNode under Vitest, so the real graph is a manual milestone (ADR-0007).

import { type AudioContextLike, type AudioNodeLike, connectMixedSources } from "./mixStreams";
import { RingBuffer } from "./ringBuffer";

/** 5 s of backpressure margin (R14): a stalled read loop loses old audio, not memory. */
export const RING_BUFFER_CAPACITY_SAMPLES = 16_000 * 5;
const AUDIO_FEED_INTERVAL_MS = 200;

// Mic-silence watch (ADR-0007). Peak amplitude, not RMS: a dead device sits at exact zero, far below a room floor.
const MIC_SILENCE_THRESHOLD = 0.004;
const MIC_SILENCE_GRACE_MS = 8_000;
const MIC_WATCH_INTERVAL_MS = 250;

export interface WorkletMessage {
  pcm: Float32Array;
  rms: number;
}

interface WorkletPortLike {
  onmessage: ((event: MessageEvent<WorkletMessage>) => void) | null;
  close(): void;
}

export interface WorkletNodeLike extends AudioNodeLike {
  readonly port: WorkletPortLike;
  disconnect(): void;
}

export interface MicMonitorNodeLike extends AudioNodeLike {
  readonly fftSize: number;
  getFloatTimeDomainData(array: Float32Array): void;
  disconnect(): void;
}

export interface LiveCaptureAudioContextLike extends AudioContextLike {
  audioWorklet: { addModule(moduleUrl: string): Promise<void> };
  createAnalyser(): MicMonitorNodeLike;
  close(): Promise<void>;
}

export interface LiveCaptureDeps {
  createAudioContext?: () => LiveCaptureAudioContextLike;
  loadWorkletModule?: (ctx: LiveCaptureAudioContextLike) => Promise<void>;
  createWorkletNode?: (ctx: LiveCaptureAudioContextLike) => WorkletNodeLike;
  createMicMonitor?: (ctx: LiveCaptureAudioContextLike) => MicMonitorNodeLike;
  now?: () => number;
  setIntervalImpl?: (handler: () => void, ms: number) => number;
  clearIntervalImpl?: (id: number) => void;
}

export interface LiveCaptureStartOptions {
  /** Ownership passes to `LiveCapture` once `start()` is called. */
  mic: MediaStream;
  system?: MediaStream | null;
  /** Absent (Online Meeting): PCM is dropped and only `getLevel()` keeps updating. */
  onPcm?: (chunk: Float32Array) => void;
  /** Called at most once; the watch stops sampling as soon as it has an answer. Absent: no monitor node is created. */
  onMicSilence?: () => void;
  /** Once per track the browser ends (sharing stopped, device gone); never after `stop()`. The capture keeps running. */
  onSourceEnded?: (source: "microphone" | "systemAudio") => void;
}

function defaultCreateAudioContext(): LiveCaptureAudioContextLike {
  return new AudioContext({ sampleRate: 16000 }) as unknown as LiveCaptureAudioContextLike;
}

async function defaultLoadWorkletModule(ctx: LiveCaptureAudioContextLike): Promise<void> {
  const workletUrl = new URL("./worklet-processor.js", import.meta.url);
  await ctx.audioWorklet.addModule(workletUrl.href);
}

function defaultCreateWorkletNode(ctx: LiveCaptureAudioContextLike): WorkletNodeLike {
  return new AudioWorkletNode(
    ctx as unknown as AudioContext,
    "pcm-capture-processor",
  ) as unknown as WorkletNodeLike;
}

function defaultCreateMicMonitor(ctx: LiveCaptureAudioContextLike): MicMonitorNodeLike {
  return ctx.createAnalyser();
}

/** Reused across recordings; not re-entrancy-guarded because `SessionController` serializes start/stop. */
export class LiveCapture {
  readonly #createAudioContext: () => LiveCaptureAudioContextLike;
  readonly #loadWorkletModule: (ctx: LiveCaptureAudioContextLike) => Promise<void>;
  readonly #createWorkletNode: (ctx: LiveCaptureAudioContextLike) => WorkletNodeLike;
  readonly #createMicMonitor: (ctx: LiveCaptureAudioContextLike) => MicMonitorNodeLike;
  readonly #now: () => number;
  readonly #setInterval: (handler: () => void, ms: number) => number;
  readonly #clearInterval: (id: number) => void;

  #ctx: LiveCaptureAudioContextLike | null = null;
  #worklet: WorkletNodeLike | null = null;
  #micMonitor: MicMonitorNodeLike | null = null;
  #micWatchIntervalId: number | null = null;
  #mic: MediaStream | null = null;
  #system: MediaStream | null = null;
  #mixTeardown: (() => void) | null = null;
  #recordStream: MediaStream | null = null;
  #feedIntervalId: number | null = null;
  #rms = 0;
  #endedListeners: AbortController | null = null;

  constructor(deps: LiveCaptureDeps = {}) {
    this.#createAudioContext = deps.createAudioContext ?? defaultCreateAudioContext;
    this.#loadWorkletModule = deps.loadWorkletModule ?? defaultLoadWorkletModule;
    this.#createWorkletNode = deps.createWorkletNode ?? defaultCreateWorkletNode;
    this.#createMicMonitor = deps.createMicMonitor ?? defaultCreateMicMonitor;
    this.#now = deps.now ?? (() => Date.now());
    this.#setInterval = deps.setIntervalImpl ?? ((handler, ms) => window.setInterval(handler, ms));
    this.#clearInterval = deps.clearIntervalImpl ?? ((id) => window.clearInterval(id));
  }

  get recordStream(): MediaStream | null {
    return this.#recordStream;
  }

  /** A bound field, so its identity stays stable for `<VuMeter getLevel>` across renders. */
  getLevel = (): number => this.#rms;

  /** A failure at any point calls `stop()` before rethrowing; `LiveCapture` owns `mic`/`system` from this call on. */
  async start({
    mic,
    system,
    onPcm,
    onMicSilence,
    onSourceEnded,
  }: LiveCaptureStartOptions): Promise<void> {
    this.#mic = mic;
    this.#system = system ?? null;
    if (onSourceEnded) this.#reportEndedTracks(onSourceEnded);

    try {
      const ctx = this.#createAudioContext();
      this.#ctx = ctx;

      await this.#loadWorkletModule(ctx);

      const worklet = this.#createWorkletNode(ctx);
      this.#worklet = worklet;

      const ringBuffer = onPcm ? new RingBuffer(RING_BUFFER_CAPACITY_SAMPLES) : null;
      worklet.port.onmessage = (event: MessageEvent<WorkletMessage>) => {
        const { pcm, rms } = event.data;
        this.#rms = rms;
        ringBuffer?.write(pcm);
      };

      const micMonitor = onMicSilence ? this.#createMicMonitor(ctx) : undefined;
      this.#micMonitor = micMonitor ?? null;

      const { recordStream, teardown } = connectMixedSources(
        ctx,
        { mic, system: this.#system },
        worklet,
        micMonitor,
      );
      this.#recordStream = recordStream;
      this.#mixTeardown = teardown;

      if (micMonitor && onMicSilence) {
        this.#startMicWatch(micMonitor, onMicSilence);
      }

      if (onPcm && ringBuffer) {
        this.#feedIntervalId = this.#setInterval(() => {
          const chunk = ringBuffer.readAvailable();
          if (chunk.length === 0) return;
          onPcm(chunk);
        }, AUDIO_FEED_INTERVAL_MS);
      }
    } catch (err) {
      this.stop();
      throw err;
    }
  }

  #reportEndedTracks(onSourceEnded: (source: "microphone" | "systemAudio") => void): void {
    const controller = new AbortController();
    this.#endedListeners = controller;
    const watch = (stream: MediaStream | null, source: "microphone" | "systemAudio") => {
      for (const track of stream?.getTracks() ?? []) {
        track.addEventListener("ended", () => onSourceEnded(source), {
          once: true,
          signal: controller.signal,
        });
      }
    };
    watch(this.#mic, "microphone");
    watch(this.#system, "systemAudio");
  }

  /** Both outcomes (signal seen, grace expired) are terminal, so the watch costs nothing for the rest of a meeting. */
  #startMicWatch(monitor: MicMonitorNodeLike, onMicSilence: () => void): void {
    const startedAt = this.#now();
    const samples = new Float32Array(monitor.fftSize);

    this.#micWatchIntervalId = this.#setInterval(() => {
      // A tick may still be queued after the watch answered or `stop()` ran; without this guard it could report silence twice, or after disarming.
      if (this.#micWatchIntervalId === null) return;
      monitor.getFloatTimeDomainData(samples);
      for (const sample of samples) {
        if (Math.abs(sample) > MIC_SILENCE_THRESHOLD) {
          this.#stopMicWatch();
          return;
        }
      }
      if (this.#now() - startedAt >= MIC_SILENCE_GRACE_MS) {
        this.#stopMicWatch();
        onMicSilence();
      }
    }, MIC_WATCH_INTERVAL_MS);
  }

  #stopMicWatch(): void {
    if (this.#micWatchIntervalId === null) return;
    this.#clearInterval(this.#micWatchIntervalId);
    this.#micWatchIntervalId = null;
  }

  /** Idempotent. The ordering mirrors the pre-U6 `teardownAudioPipeline`. */
  stop(): void {
    this.#endedListeners?.abort();
    this.#endedListeners = null;
    if (this.#feedIntervalId !== null) {
      this.#clearInterval(this.#feedIntervalId);
      this.#feedIntervalId = null;
    }
    this.#stopMicWatch();
    this.#mixTeardown?.();
    this.#mixTeardown = null;
    this.#micMonitor?.disconnect();
    this.#micMonitor = null;
    this.#worklet?.port.close();
    this.#worklet?.disconnect();
    this.#worklet = null;
    this.#mic?.getTracks().forEach((track) => {
      track.stop();
    });
    this.#mic = null;
    this.#system?.getTracks().forEach((track) => {
      track.stop();
    });
    this.#system = null;
    void this.#ctx?.close();
    this.#ctx = null;
    this.#recordStream = null;
    this.#rms = 0;
  }
}
