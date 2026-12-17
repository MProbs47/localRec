# ADR-0007: Live audio is captured through one bounded graph, with a mic tap before the sum and fixed-capacity buffering

- **Status**: accepted
- **Date**: 2026-12-17

## Context and decision

Until now these decisions were recorded as comments in `audio/liveCapture.ts`, `mixStreams.ts`,
`ringBuffer.ts`, `recorder.ts`, `systemAudio.ts` and `worklet-processor.js`; the text below records them.
Decoding of post-hoc files is covered by ADR-0004 and ADR-0005.

- **One graph for Local Recording and Online Meeting.** `LiveCapture` runs the same `start()` through
  `connectMixedSources`; mic and system streams both feed the worklet (transcription and VU) and one
  recording destination. `recordStream` is always the mix destination's `.stream`, even mic-only. From `start()` on `LiveCapture` owns both streams: `stop()`, and a failed
  `start()`, stop their tracks and close the `AudioContext`. It is not re-entrancy-guarded, because
  `SessionController` already serializes start and stop. Real Web Audio does not exist under Vitest, so the
  modules use narrow structural interfaces and the real graph is a manual milestone.
- **Mic monitor taps before the sum.** The worklet's RMS sees the sum of mic and remote side, so in a
  meeting a dead microphone is drowned out and the VU meter keeps moving. A pure tap off the mic source,
  before anything is summed, is the only place that difference is visible; it routes nowhere, so it cannot
  colour the recording or the transcription feed. Local Recording has one source and needs none.
- **Mic-silence watch.** A Bluetooth headset can stay in playback-only mode when a call starts: the device
  exists, `getUserMedia` succeeds, the track delivers silence. The threshold is peak amplitude, not RMS
  (0.004, about -48 dBFS): a room floor peaks well above it while a dead device sits at exact zero, and the
  question is "delivering anything", not "is someone talking". The 8 s grace window is long enough not to
  accuse slow profile switching and short enough to still save the recording. The watch reports at most
  once and stops sampling as soon as it has an answer in either direction; a queued tick after that must
  not report again.
- **Ring buffer (R14, KTD4).** Fixed capacity, never grows: writing past it overwrites the oldest unread
  samples, so a slow consumer loses old audio instead of growing memory over a 4 h session (capacity is 5 s
  at 16 kHz). No `SharedArrayBuffer` or `Atomics`: the app ships without COOP/COEP, which would break the
  model download. Samples cross thread boundaries by `postMessage` with the `.buffer` transferred.
- **Worklet duplicates `resampleLinear` and `computeRms`.** An AudioWorklet module has its own import
  graph, and module-worklet `import` support and bundler `new URL(...)` resolution vary across engines and
  tooling versions, so a dependency-free duplicate beats a cross-module import whose bundling is
  unverified for this Vite version. `resample.ts` and `worker/segmentation.ts` stay the tested sources of
  truth; a change to the math is made in both places. Stereo input is averaged over all channels so a mic
  hot on one channel is not dropped. The VU level is smoothed in the worklet (about 100 ms, alpha from each
  quantum's real duration) so it reflects the microphone and not transcription progress. The real
  `sampleRate` is checked, never assumed to be 16 kHz (KTD10).
- **Recorder (KTD6, R9).** `MediaRecorder` runs parallel to the model pipeline and is independent of the
  ring buffer. `audio/webm;codecs=opus` is preferred; Safari/iOS supports neither WebM nor Opus and needs
  `audio/mp4`; selection is pure feature detection with no user toggle, and falls back to the browser
  default when neither is supported. The 5 s timeslice is the low end of the planned 5-10 s window: about
  2880 chunks over 4 h, cheap for append-only writes, and a mid-session crash loses at most 5 s of audio.
  The `MediaRecorder` global is reached through `globalThis` so test files, typechecked without the DOM
  lib, never spell the ambient identifier.
- **System audio (KTD-M1, KTD-M3).** Chromium hands out audio only alongside a video surface, so the
  request is `audio: true` plus video, and the video tracks are stopped and removed at once. The other
  constraints only pre-sort the picker and the browser may ignore them: `displaySurface: monitor` (a
  Teams/Zoom desktop app is audible only via system audio), `systemAudio: include`,
  `selfBrowserSurface: exclude`, `surfaceSwitching: exclude`. A forgotten "share audio" checkbox cannot be
  pre-ticked and is a permanent failure mode, so `no-audio-track` stays an explained outcome; picker
  cancellation (`NotAllowedError`/`AbortError`) is not a failure. `SystemAudioError#reason` lets callers
  branch without matching messages. The "Online Meeting" gate is the presence of `getDisplayMedia`, a
  coarse proxy for Chromium desktop without UA sniffing.

## Rejected alternatives

None recorded in the code.

## Enforced by

`liveCapture.test.ts`, `mixStreams.test.ts`, `ringBuffer.test.ts`, `recorder.test.ts` and
`systemAudio.test.ts` against fakes. The real Web Audio graph, `MediaRecorder` and `getDisplayMedia` cannot
run under Vitest and are a manual milestone.

## Measure

None recorded in the code.
