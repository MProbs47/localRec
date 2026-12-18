# ADR-0008: Two model workers behind one Engine; speakers are segmented and embedded per range and clustered once

- **Status**: accepted
- **Date**: 2026-12-17

## Context and decision

What the comments of `engine/`, `worker/` and `diarization/` (apart from `clustering.ts`, see ADR-0006)
stated before they were shortened to the constraint at the code. Speaker clustering is ADR-0006, the
Diagnostics Journal ADR-0002.

### Engine and workers

- **One host, two workers (KTD15).** `engine/engine.ts` is the main-thread host over both model workers.
  The transcription worker is created eagerly; the diarization worker lazily on the first `diarizer()`
  call and never during recording, so there is no GPU contention with live Whisper. Workers cannot run
  under Vitest, so the factory and the Comlink wrap are injected.
- **Stop ordering.** `stopLive()` resolves only after the trailing `final` block reached `onSegment`:
  `driver.stop()` flushes once before it resolves, and that flush posts the `final` by raw
  `postMessage` strictly before Comlink posts the resolution of `stop()`. Comlink ignores messages
  without its own envelope, so raw and Comlink messages coexist on one endpoint.
- **`Engine.dispose()` is not called from an effect cleanup.** Doing so caused the "model load stuck at
  0 %" hang. A dead worker never answers the in-flight call, so a worker `error` publishes `failed`
  instead of leaving the UI at `downloading` 0 %.
- **Stall watchdog of `load()`.** It is reset on every progress tick and catches a GPU-driver deadlock.
  It is generous and not a download timeout: shader compilation can run long without ticks.
- **Diarization host watchdogs (R20).** One step and the final clustering have separate, provisional,
  generous budgets (the clustering is O(segments²) or worse). A watchdog firing during healthy work is
  worse than none; a budget is not to be widened to silence a real stall. The Comlink call is not
  cancellable, so after a stall the host terminates the worker and drops both handles. `#busy` tracks
  the worker, not the caller (set until the underlying promise settles) so a retry cannot start a second
  run on a worker still busy; it is cleared on teardown because the abandoned promise never settles.
- **Localised rejection texts are injected** into `DiarizationHost`: `engine.ts` is the one file in
  `src/engine` allowed to import i18n (`trust/i18nBoundary.test.ts`), and these messages go straight on
  screen.
- **Prefetch of the ~40 MB diarization model set** after transcription is `ready`, so the Offline
  Promise covers the whole app. A failure is only journaled (SD-3, `MODEL_PREFETCH_FAILED`); the lazy
  path remains.

### Ranged diarization (KTD6, KTD13)

- **Segment and embed per range, cluster once.** There is no whole-recording entry point; a whole file is
  a run with one range. An async iterable does not cross Comlink, so the worker holds the accumulation
  and exposes a trio: `beginRangedDiarization` (explicit reset, because the worker outlives a run),
  `segmentAndEmbedRange`, `finishDiarization`.
- **Clustering waits for the last range for correctness, not cost.** The share floor is computed against
  the summed total and the known-count reconciliation re-cuts the whole population; per-range clustering
  would corrupt both. One embedding is 256 floats, so a 4 h recording is single-digit MB.
- **Run token.** Without it a second run would silently receive the remaining ranges of the first and mix
  two recordings into one speaker count with nothing throwing. A counter makes a mismatch message say
  which run was stale.
- **Per-range length bucketing** makes embeddings differ slightly from a whole-file run; this is not
  chased to bit-identity. Speaker count and timeline shape must not change.
- **Time order before clustering** is a precondition: a segment without signal inherits its temporal
  neighbour's speaker (R10). Merging adjacent same-speaker turns (KTD14) also rejoins a turn split by a
  range boundary (R9).
- **Defaults.** Minimum reliable duration 1500 ms: calibrated on real WeSpeaker embeddings, a 2-speaker
  meeting clustered into 2 only once shorter segments stopped defining speakers. Cluster threshold 0.5:
  pyannote's 0.7045 does not transfer (centroid versus average linkage, different distance scale); on one
  real 2-speaker interview a sweep separated voices at every cut in [0.35, 0.55] and collapsed them from
  0.65 up. It is one recording's calibration. Minimum speaker share 0.1: reasoned, not hardware-calibrated.
  Embed batch size 16: a middle ground pending on-device tuning.

### Models

- **ONNX Runtime import and env.** `diarization.worker.ts` must import `onnxruntime-web/webgpu`,
  transformers.js' own specifier. A bare `onnxruntime-web` is a second, complete runtime with its own
  `env` singleton: the WASM path pin would miss transformers.js' env and leave it on its jsdelivr default
  (CSP-blocked in production), and the bundler would emit a 26.1 MB never-fetched `.wasm`, over
  Cloudflare Pages' 25 MiB per-file limit. Both entries export the same surface and backends.
- **Threads.** The diarization models are WASM-only, so `numThreads` on the shared singleton covers both;
  `worker-src 'self' blob:` already allows the pthread pool, so no CSP change, only the isolation behind
  `SharedArrayBuffer`. The transcription worker is pinned to one thread (KTD4, KTD10): once cross-origin
  isolated, ort defaults an unset value to `min(4, ceil(hardwareConcurrency/2))`, an unmeasured change on
  the WebGPU path; raising it is a separate decision.
- **Whisper dtype (KTD-W4(c)).** fp16 encoder plus q4f16 decoder: a full-q4f16 encoder was measurably too
  lossy on Swiss-German (hallucinated text, mangled proper nouns) while fp16 held live RTF < 1. The keys
  are the ONNX session names `encoder_model` and `decoder_model_merged`; wrong keys silently fall back to
  the multi-GB fp32 weights, which blow the ArrayBuffer allocation. A q8 decoder on WebGPU produces
  garbage (transformers.js #1317, KTD-W4(a)); `chunk_length_s` stays <= 29 because 30 breaks long-form
  chunking (#1358, KTD-W4(b)).
- **Language.** transformers.js has no language detection (a missing language falls back to
  `<|en|>` and effectively translates), so a fixed language is always passed; the UI starts on `'de'`. A transcription reports no fraction (the
  long-form path has no per-chunk hook in 4.2.0); the UI shows the phase, "range x of N" and elapsed time.
- **Fbank (SD-1).** Computed outside the ONNX graph, following the two reference implementations for this
  export. `waveformScale` (32768) is load-bearing: the log-mel floor is absolute, and unscaled audio
  clamped 15–32 % of the log-mel values on speech-like input versus 0 % scaled, exactly the quiet and
  high-frequency cells that carry speaker identity. Both references pass Hamming explicitly although
  Kaldi's default is Povey.
- **Embedding batches (roadmap 1a).** Each `session.run` has fixed WASM overhead, so segments are stacked
  into one tensor, zero-padded to the longest member. The pooling has no length mask, so `diarize.ts`
  length-buckets to keep the perturbation small. CMN stays per segment. A dynamic batch axis of the export
  is a hardware-milestone assumption; a fixed batch=1 export fails as an ort shape error (SD-3 fallback).
- **Segmentation (SD-1).** The pyannote model takes exactly 10 s, so the PCM is cut into non-overlapping
  windows, the last zero-padded. Pyannote's local speaker ids are dropped (not globally consistent) and
  regions stay unmerged: they are emitted per local speaker, so merging would blend speakers, and fewer
  regions starve the clustering of the evidence its thresholds are calibrated on.
- **Alignment (SD-2).** A speaker is only added to a transcript segment, by maximum overlapped time; ties
  go to the lower speaker index. No timeline means `speaker: null` (SD-3).

## Rejected alternatives

- A bare `onnxruntime-web` import: a second complete runtime with its own `env`, so the WASM path pin misses
  transformers.js' env (CSP-blocked jsdelivr default) and a 26.1 MB `.wasm` breaks Cloudflare Pages' 25 MiB limit.
- A full-q4f16 Whisper encoder: measurably too lossy on Swiss-German (hallucinated text, mangled proper nouns).
- A q8 Whisper decoder on WebGPU: produces garbage (transformers.js #1317, KTD-W4(a)).
- pyannote's 0.7045 cluster threshold: does not transfer (centroid versus average linkage, different distance scale).
- Clustering per Range: would corrupt the share floor and the known-count reconciliation, which need the whole population.
- Merging pyannote regions: they are emitted per local speaker, so merging would blend speakers and starve the clustering of the evidence its thresholds are calibrated on.

## Enforced by

`engine.test.ts`, `diarizationHost` through it, `runToken.test.ts`, `align.test.ts`, `embedding.test.ts`,
`features.test.ts`, `segmentation.test.ts`, `diarize.test.ts` and `whisperEngine.test.ts` with fakes. The
workers, WebGPU and the real models cannot run in this container: pyannote and WeSpeaker end to end,
same-origin ORT WASM paths offline, WeSpeaker on the WASM EP, the exact Fbank parity with torchaudio and
Whisper load, warm-up and quality are manual hardware milestones.

## Measure

- The diarization watchdog budgets (step and finish, R20) are provisional and generous: narrow them once
  real-hardware measurement exists; do not widen them to silence a real stall.
- `DEFAULT_CLUSTER_THRESHOLD` (0.5) is one Recording's calibration. The `[diarize]` console sweep log that
  let the next run re-judge it is gone (the app no longer writes to the console); what remains is the
  per-run Diagnostics Journal detail `SPEAKER_PASS_STATS` (segment and reliable counts, known speaker
  count, phase-1 and kept speaker durations), which records no threshold sweep.
