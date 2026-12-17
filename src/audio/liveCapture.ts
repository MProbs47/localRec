/**
 * The live audio-capture graph behind one deep module (CONTEXT.md "Live
 * Capture"), constructed once per mount and reused across recordings. Both
 * Capture Modes go through the same `start()` → `connectMixedSources` path
 * (`mixStreams.ts`); `recordStream` is always the mix destination's
 * `.stream`, even mic-only. From `start()` on, `LiveCapture` owns both
 * `mic`/`system` streams — `stop()`, and a failed `start()`, stop both
 * streams' tracks and close the `AudioContext`.
 *
 * Narrow structural interfaces, not the ambient DOM types: none of
 * `AudioContext`, `AudioWorkletNode` or `audioWorklet.addModule` exist under
 * Vitest, so the real Web Audio graph stays a manual milestone and this
 * module's wiring/feed/teardown ordering is exercised against fakes.
 */

import { type AudioContextLike, type AudioNodeLike, connectMixedSources } from "./mixStreams";
import { RingBuffer } from "./ringBuffer";

/** 5s of backpressure margin (R14) — a stalled read loop loses old audio, not memory. */
export const RING_BUFFER_CAPACITY_SAMPLES = 16_000 * 5;
/** How often the feed loop drains the ring buffer into `onPcm` — only runs when a live transcription feed is wired (see the class doc). */
export const AUDIO_FEED_INTERVAL_MS = 200;

/**
 * Mic-silence watch — the three numbers behind `onMicSilence`. A Bluetooth
 * headset can stay in playback-only mode when a call starts: the mic device
 * exists, `getUserMedia` succeeds, and the track delivers pure silence for
 * the whole session, invisible in a meeting because the VU meter sums mic
 * and remote.
 *
 * `MIC_SILENCE_THRESHOLD` is peak amplitude, not RMS: a real room floor peaks
 * well above 0.004 ≈ -48 dBFS, while a dead device sits at exact zero — far
 * below speech, since this must answer "delivering anything", not "is
 * someone talking".
 *
 * `MIC_SILENCE_GRACE_MS` is how long the watch stays quiet after `start()` —
 * long enough that slow Bluetooth profile switching isn't accused too early,
 * short enough to still save the recording.
 */
export const MIC_SILENCE_THRESHOLD = 0.004;
export const MIC_SILENCE_GRACE_MS = 8_000;
/** How often the watch samples the monitor while the grace window runs. */
export const MIC_WATCH_INTERVAL_MS = 250;

/** Shape posted by the AudioWorklet (`worklet-processor.js`): PCM to the ring buffer, RMS to the VU meter. */
export interface WorkletMessage {
  pcm: Float32Array;
  rms: number;
}

/** The narrow slice of `MessagePort` the worklet handler needs. */
export interface WorkletPortLike {
  onmessage: ((event: MessageEvent<WorkletMessage>) => void) | null;
  close(): void;
}

/** The narrow slice of `AudioWorkletNode` this module depends on — an `AudioNodeLike` (connects into `connectMixedSources`) plus its message port and disconnect. */
export interface WorkletNodeLike extends AudioNodeLike {
  readonly port: WorkletPortLike;
  disconnect(): void;
}

/** The narrow slice of `AnalyserNode` the mic-silence watch reads — a tap on the mic branch (`mixStreams.ts`'s `MicMonitorNode`). */
export interface MicMonitorNodeLike extends AudioNodeLike {
  readonly fftSize: number;
  getFloatTimeDomainData(array: Float32Array): void;
  disconnect(): void;
}

/** `mixStreams.ts`'s `AudioContextLike` plus the worklet-module load, mic monitor and context teardown this module additionally needs. */
export interface LiveCaptureAudioContextLike extends AudioContextLike {
  audioWorklet: { addModule(moduleUrl: string): Promise<void> };
  createAnalyser(): MicMonitorNodeLike;
  close(): Promise<void>;
}

export interface LiveCaptureDeps {
  /** Creates the 16 kHz capture context. Defaults to `new AudioContext({ sampleRate: 16000 })`. */
  createAudioContext?: () => LiveCaptureAudioContextLike;
  /** Loads `worklet-processor.js` into `ctx`. Defaults to the real `audioWorklet.addModule` against this module's own URL. */
  loadWorkletModule?: (ctx: LiveCaptureAudioContextLike) => Promise<void>;
  /** Creates the `pcm-capture-processor` node on `ctx`. Defaults to `new AudioWorkletNode(ctx, 'pcm-capture-processor')`. */
  createWorkletNode?: (ctx: LiveCaptureAudioContextLike) => WorkletNodeLike;
  /** Creates the mic-silence monitor on `ctx`. Defaults to `ctx.createAnalyser()`. */
  createMicMonitor?: (ctx: LiveCaptureAudioContextLike) => MicMonitorNodeLike;
  /** Reads elapsed milliseconds for the mic-silence grace window. Defaults to `Date.now` (injectable so tests don't wait 8 real seconds). */
  now?: () => number;
  /** Injectable timer (tests). Defaults to `window.setInterval`. */
  setIntervalImpl?: (handler: () => void, ms: number) => number;
  /** Injectable timer (tests). Defaults to `window.clearInterval`. */
  clearIntervalImpl?: (id: number) => void;
}

export interface LiveCaptureStartOptions {
  /** The device microphone — always present. Ownership passes to `LiveCapture` once `start()` is called (see class doc). */
  mic: MediaStream;
  /** Online Meeting's system-audio share. Absent/null for Local Recording (mic-only). */
  system?: MediaStream | null;
  /** Present → live transcription feed (Local Recording): the ring buffer + 200ms interval run, calling this with each drained chunk. Absent → Online Meeting: PCM is dropped, only `getLevel()` keeps updating. */
  onPcm?: (chunk: Float32Array) => void;
  /**
   * Present → watch the mic branch alone and call this ONCE if it delivered
   * nothing but silence for `MIC_SILENCE_GRACE_MS` (see those constants).
   * Never called again afterwards, and never called at all once any signal
   * was seen — the watch stops sampling the moment it has its answer, in
   * either direction. Absent → no monitor node is created at all.
   */
  onMicSilence?: () => void;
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

/**
 * The live audio-capture graph a Recording Session owns while active — see
 * the file header for the full design. One instance is constructed per
 * mount and reused across recordings (`start()`/`stop()` many times); it is
 * not itself re-entrancy-guarded (`SessionController`'s private
 * exclusive-run guard, published as `busy`, already serializes start/stop at
 * the call site — see `sessionController.ts`).
 */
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

  constructor(deps: LiveCaptureDeps = {}) {
    this.#createAudioContext = deps.createAudioContext ?? defaultCreateAudioContext;
    this.#loadWorkletModule = deps.loadWorkletModule ?? defaultLoadWorkletModule;
    this.#createWorkletNode = deps.createWorkletNode ?? defaultCreateWorkletNode;
    this.#createMicMonitor = deps.createMicMonitor ?? defaultCreateMicMonitor;
    this.#now = deps.now ?? (() => Date.now());
    this.#setInterval = deps.setIntervalImpl ?? ((handler, ms) => window.setInterval(handler, ms));
    this.#clearInterval = deps.clearIntervalImpl ?? ((id) => window.clearInterval(id));
  }

  /** The stream `startOpusRecorder` should record — the mix destination's `.stream` (see the file header's "unified graph" note). `null` before `start()`/after `stop()`. */
  get recordStream(): MediaStream | null {
    return this.#recordStream;
  }

  /**
   * The latest smoothed mic level (`worklet-processor.js`'s RMS), 0 before
   * `start()`/after `stop()`. Declared as a bound instance field (not a
   * method needing `.bind`) so it stays referentially STABLE across the
   * instance's lifetime — `<VuMeter getLevel={liveCapture.getLevel} />`
   * never needs a fresh callback per render.
   */
  getLevel = (): number => this.#rms;

  /**
   * Builds the capture graph: `AudioContext(16k)` → worklet module load →
   * worklet node → `connectMixedSources(ctx, {mic, system}, worklet)` → (if
   * `onPcm`) the ring buffer + feed interval. From this call on,
   * `LiveCapture` owns `mic`/`system` (see file header) — a failure ANY
   * point in this method tears everything acquired so far back down
   * (`stop()`, idempotent-safe against partial state) before rethrowing, so
   * the caller never has to reason about a half-built graph.
   */
  async start({ mic, system, onPcm, onMicSilence }: LiveCaptureStartOptions): Promise<void> {
    this.#mic = mic;
    this.#system = system ?? null;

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

      // Only built when someone asked to be told (Online Meeting) — Local
      // Recording's VU meter already IS the mic, nothing to disambiguate.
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

  /**
   * Samples the mic-only monitor every `MIC_WATCH_INTERVAL_MS` until it has
   * an answer, then stops sampling — either because signal was seen (the
   * device works, nothing to report, ever) or because the grace window
   * expired with nothing but silence (report once). Both outcomes are
   * terminal, so the watch costs nothing for the rest of a long meeting.
   */
  #startMicWatch(monitor: MicMonitorNodeLike, onMicSilence: () => void): void {
    const startedAt = this.#now();
    const samples = new Float32Array(monitor.fftSize);

    this.#micWatchIntervalId = this.#setInterval(() => {
      // A tick can still be queued when the watch has already answered (both
      // outcomes clear the interval, and `stop()` clears it too) — without
      // this guard such a straggler could report silence a second time, or
      // report it at all after the watch was disarmed.
      if (this.#micWatchIntervalId === null) return;
      monitor.getFloatTimeDomainData(samples);
      for (const sample of samples) {
        if (Math.abs(sample) > MIC_SILENCE_THRESHOLD) {
          this.#stopMicWatch(); // the mic is alive — done watching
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

  /**
   * Full teardown, idempotent (a second/pre-`start()` call is a safe no-op):
   * clears the feed interval, disconnects the mix source nodes, closes the
   * worklet port + disconnects the node, stops BOTH `mic` and `system`
   * tracks, closes the `AudioContext`, and resets `getLevel()` to 0. Mirrors
   * the pre-U6 `teardownAudioPipeline`'s exact ordering.
   */
  stop(): void {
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
    this.#mic?.getTracks().forEach((track) => track.stop());
    this.#mic = null;
    this.#system?.getTracks().forEach((track) => track.stop());
    this.#system = null;
    void this.#ctx?.close();
    this.#ctx = null;
    this.#recordStream = null;
    this.#rms = 0;
  }
}
