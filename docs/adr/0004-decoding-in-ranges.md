# ADR-0004: Post-hoc audio is decoded in consecutive Ranges by mediabunny and WebCodecs, failing closed before the first Range

- **Status**: accepted
- **Date**: 2026-12-17

## Context and decision

`audio/fileRangeReader.ts` is the one component that knows containers and codecs (R4); everything to its
right sees only 16 kHz mono Ranges. What its comments state:

- **Mediabunny demuxes, the browser decodes.** The container is demuxed in TypeScript and packets go to
  WebCodecs `AudioDecoder`: no runtime dependency, no `.wasm`, so an import works offline on first load.
  The codec set is the browser's (KTD12); AC-3, DTS and xHE-AAC stay undecodable. The file is read a Range
  at a time from disk, with no `AudioContext` and no whole-file decode.
- **Fail closed before any Range is requested.** An empty file, no primary audio track, a duration at or
  below zero, a duration beyond `MAX_DURATION_SEC` (24 h) or an undecodable codec throws a coded
  `AudioDecodeError`, never a raw demuxer exception. The whole open sequence is wrapped because the
  demuxers are assertion-heavy; an already-coded error keeps its code and reason and becomes the `cause`.
- **Why 24 h.** The range count and the loop are driven by the declared duration, so a malformed or crafted
  one would make `ranges()` iterate almost forever. It is coded `AUDIO_DECODE_REJECTED`, not a new code:
  that code already means "this reader refuses to act on the container or codec", the taxonomy in
  `audioDecode.ts` is pruned deliberately and not owned here, `AUDIO_EMPTY_FILE` is for duration at or
  below zero, and `AUDIO_RANGE_READ_FAILED` is for a Range dying mid-run.
- **Duration is the precise one** (`computeDuration()`), since Range arithmetic depends on it. On the app's
  own `.webm` (no Cues) establishing it is a full cluster walk, so `onScanProgress` reports a fraction that
  is monotonic: the demuxer seeks backwards, and a bar that goes backwards reads as a fault.
- **Named-codec diagnostics (R6).** `canDecode()` returns `false` instead of throwing; the failure then
  names the codec the reader reported. The report sniffs only a bounded head (`DIAGNOSTIC_HEAD_BYTES`,
  1 MiB), so it can still be built when a whole-blob allocation is what failed, and never throws, because
  a diagnostics bug that masked the real failure is worse than none.
- **A failing Range does not end the Run (R19, owner decision).** It comes through carrying its own
  `error` and the consumer marks the Gap. The report is built for the first failure only: it re-reads the
  head and sniffs the container, and a dead decoder fails every remaining Range with the same story.
- **One production entry (KTD16).** `openProductionRangeSource` serves import and speaker annotation, so
  both share the failure behaviour. The caller owns `dispose()` and calls it in a `finally`; undisposed
  inputs accumulate across imports and re-runs.
- **Reality boundary.** `openInput` and `createSampleReader` are injected, because there is no WebCodecs
  under Vitest; only `openMediabunnyInput` and `createMediabunnySampleReader` are untested.

## Rejected alternatives

- **A decoder in `.wasm`**: adds a runtime dependency and breaks offline-first-load.
- **Decoding the whole file through `AudioContext`**: holds the whole recording in memory.

## Enforced by

`fileRangeReader.test.ts` with injected fakes. The real demuxer and decoder are a hand test in a
WebCodecs browser.

## Measure

A file with an undecodable codec reports the codec by name and not a generic failure; a multi-hour
import keeps memory flat.
