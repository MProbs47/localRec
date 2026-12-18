# ADR-0009: A Run is walked once in Ranges whose Seams are healed by a lead-in and a defer window, and a superseded speaker pass is discarded by a run token

- **Status**: accepted
- **Date**: 2026-12-17

## Context and decision

The code cites ADR-0009 for these decisions (`session/rangeWindowing.ts`, `importPipeline.ts`,
`liveBlockDriver.ts`, `speakerStage.ts`, `postHocRun.ts`); the text below records what the comments
stated before they were shortened. ADR-0001 covers the recording lifecycle, ADR-0004 the Range reader.

### Seams between Ranges (`rangeWindowing.ts`, `importPipeline.ts`)

- **Overlap is a transcription-only lead-in.** Whisper has no cross-window attention, so a word at a
  buffer's cut-off can be truncated. The previous Range's trailing `overlapMs` is prepended to the next
  buffer so a sentence cut by a Seam is heard whole at least once. The Range grid itself does not move:
  Ranges stay whole multiples of the segmentation window (KTD5), because speaker segmentation windows
  internally at that size. `overlapTail` uses `slice`, not `subarray`: a view would pin the whole Range's
  buffer alive for the next Range.
- **Dedup is by timestamp, not text.** A monotonic `committedUntilMs` advances past every segment whose
  midpoint already fell before it. This is one-sided: it can skip a later duplicate, but cannot take back a
  segment already emitted whose own buffer cut it off mid-sentence.
- **Defer window (C1), opted into only by the ranged post-hoc path** (the live driver always has a fresh
  window coming, so its `deferred` is empty). A segment is withheld, and does not advance
  `committedUntilMs`, when it is potentially truncated (`endMs >= cutMs`; `>=` because the ordinary case is
  a segment landing exactly on the buffer's end, Whisper never reporting a timestamp past audio it was not
  given) AND recoverable (`startMs >= leadInStartMs`, the global start of the tail the next Range gets,
  taken from the tail's real length because `overlapTail` clamps). A segment starting earlier only partly
  overlaps the next lead-in, so withholding it could lose the rest for good: it is emitted now.
  - (b) The withheld segments are resolved one Range later. With a lead-in, the lead-in IS their audio, so
    that Range hears them whole and the withheld copy is discarded rather than emitted twice.
  - (c) With no lead-in (non-contiguous or empty next Range) or at the Run's end, nobody will re-hear
    them, so they are emitted truncated, which beats losing the sentence. `flush()` must be called once
    after the last Range. `committedUntilMs` advances over them so a stray later duplicate still dedups.
  - An empty Range clears the tail and emits pending: its neighbours are no longer adjacent.
- **C2: contiguity is a 1 ms tolerance, not equality.** `tailEndMs` is computed from the PCM length, while
  the next Range's `startMs` is an independent `Math.round(startSec * 1000)` in `pcmRangeSource.ts`. A
  Range decoding a fraction short (encoder gap, truncated last packet, resample rounding) would make exact
  equality silently drop the lead-in, with no log and no marker, which is the truncation the overlap exists
  to prevent. One sample at 16 kHz is 0.0625 ms, so 1 ms is above any rounding remainder and below any
  genuine gap.
- **The tail is taken before the engine call.** `transcribeFile` transfers the buffer to the worker, and
  with no lead-in that buffer IS `range.pcm`; reading the tail afterwards would hand the next Range an
  empty lead-in.
- **A refused write does not end a Run.** `handleFinal` is awaited so `stop()`'s drain sees every write in
  order, but its rejection is swallowed: it was already reported through `onPersistenceFailure`, and the
  live path makes the same call.

### The live driver buffer (`liveBlockDriver.ts`)

- **The buffer is capped at `maxBufferMs` (default `windowMs * 3`).** Under sustained RTF > 1 or long
  silence nothing commits, so the overlap-prune never advances and the buffer would grow without bound
  (runaway latency and memory). Above the cap the oldest buffered audio is dropped (no Gap marker is written; the
  engine cannot keep up, and dropping beats unbounded memory and ever-growing latency) and the committed
  boundary is advanced past the dropped region so the monotonic dedup invariant holds. The default is
  generous enough that normal RTF < 1 operation (about one window plus one transcribe's worth of incoming
  audio) never drops a sample.
- **No audio is lost across the `await transcribe(...)`.** `window` is a snapshot of `#pendingPcm`;
  `pushAudio` reassigns `#pendingPcm` to a new, larger array and never mutates the snapshot. Pruning reads
  the current `#pendingPcm` and drops only samples before the new commit boundary, so audio appended
  meanwhile survives. Ticks during an in-flight transcribe return at once and audio accumulates.
- **A throwing `transcribe()` skips that cycle** (no commit, no prune) and reports through `onError`
  instead of an unhandled worker rejection; the next tick retries.
- **Timers use `self.*`, not `window.*`**: the driver runs in the transcription worker, and the bare global
  `setInterval` changes its return type to `NodeJS.Timeout` once `@types/node` is on the program
  (`tsconfig.test.json`).

### The speaker stage (`speakerStage.ts`, `postHocRun.ts`, `diarizationRun.ts`)

- **A run token guards every effect of a speaker pass.** Every entry point mints a new `RunToken` in
  `#beginSession()`, synchronously, so a speaker pass of the previous Run is stale from the first instant of
  the new one. All effects go through `#forCurrentRun`, which throws `StaleRunError` for a superseded
  token; `effect` is synchronous, so nothing moves between the check and the write. The discard happens
  silently at the two boundaries where a pass's effects land. The token is modelled on, but not shared
  with, the diarization worker's own run-token gate (a different failure one layer down). A progress touch
  absorbs the error itself, because thrown into `postHocRun`'s Range loop it would count as a failed Range.
  The status flag does not decide whose writes land: the token does.
- **SD-2: a rename rewrites the exported `-sprecher.*` files in place** (`writeSpeakerTranscripts` opens
  `{ truncate: true }`), reading names through one resolver so the first write and a later rewrite agree.
  The rewrite is single-flight, latest-wins: `SpeakerView` calls once per keystroke, and overlapping
  truncating rewrites would let an older write commit last. Renames arriving meanwhile coalesce into one
  follow-up. Names reset per Run, since speaker indices are not shared across Recordings.
- **SD-3: the speaker half is an enrichment.** Any failure resolves to `diarized: false` with every speaker
  `null`, never a throw. Inside `postHocRun` a failed consumer is switched off for the rest of the Run
  instead of retried per Range, because a worker whose ORT session died answers every Range the same way;
  the transcription half stays fatal.
- **One walk over the audio (R2).** `postHocRun` is the one Range loop. The transcription half is a single
  optional `transcription` pair, so a transcriber without a coordinator (or the reverse) cannot be
  expressed. A Range that could not be read leaves a Gap marker through the ordinary segment path, so it
  reaches `.txt`, `.srt`, the `SessionStore` and the screen, not only a dismissible status line. Once
  neither consumer is left the loop breaks, since decoding Ranges nobody reads is indistinguishable from
  still working (R20 watchdog); the final `flush()` sits after the loop so the `break` cannot skip it.
  A buffer needed by both consumers is copied first, since the first to receive it takes ownership.
- **`importPipeline.ts` reuses `RecordingCoordinator`** rather than a parallel writer path, so an imported
  file gets the same `.txt`/`.srt` exports and crash-recoverable `SessionStore` mirror a live recording does.

## Rejected alternatives

- **Exact equality for contiguity (C2)**: a Range decoding a fraction short would silently drop the
  lead-in, with no log and no marker; see the 1 ms tolerance above.
- **A `subarray` view for `overlapTail`**: it would pin the whole Range's buffer alive for the next Range.
- **An unbounded live buffer**: under sustained RTF > 1 or long silence nothing commits, so it would grow
  without bound (runaway latency and memory).
- **Per-Range retry after a failed consumer**: a worker whose ORT session died answers every Range the same
  way, so the consumer is switched off for the rest of the Run.
- **Two separate optional transcription fields**: every use had to re-ask whether both were present, and the
  types allowed a transcriber without a coordinator or the reverse; one optional pair makes the invalid
  combination unspeakable.
- **One progress sweep across both phases**: decoding and transcribing have unrelated units, and a shared
  bar would have to lie about one of them; no screen consumed a fraction, so the UI shows the phase, "range x of N" and elapsed time.
- **A parallel writer path for an import**: the import would lack the live path's exports and
  crash-recoverable mirror.

## Enforced by

`rangeWindowing.test.ts`, `importPipeline.test.ts`, `postHocRun*.test.ts`, `liveBlockDriver*.test.ts`,
`rangeDiarizationConsumer.test.ts` and `sessionController.*.test.ts`, with injected fakes. Real live-feel
(RTF, latency to first block, WebGPU backlog) and the real worker cannot run under Vitest and stay a
manual milestone.

## Measure

None recorded in the code.
