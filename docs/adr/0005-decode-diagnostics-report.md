# ADR-0005: A failed decode attaches a plain-text report built from sniffed bytes, which never throws and never carries a file name

- **Status**: accepted
- **Date**: 2026-12-17

## Context and decision

`audio/audioDiagnostics.ts` builds the copy-paste report that a failed decode attaches to its
`AudioDecodeError`. What its comments state:

- **Best-effort, never throws.** The report runs inside an error path, where a diagnostics bug masking the
  real failure would be worse than no diagnostics. `sniffContainer` is total and reports every giving-up
  point as a note.
- **Facts arrive as parameters.** `MediaSource` does not exist in Node or Vitest, so the builder takes every
  fact as an argument; the real `globalThis` lookup happens only in `collectAudioDecodeDiagnostics()`. The
  `audio context:` line is built by the reader (`fileRangeReader.ts`), because only it knows the context
  that actually decodes, and is passed in as `failure.audioContext`. It is not looked up here again: a line
  describing a context nothing uses is worse than none.
- **Sniff the bytes, not `File.type`.** A remuxed track keeps its original codec: an `.m4a` whose `stsd`
  says `ac-3` still reports `audio/mp4`. `moov` may sit at the end of the file (ffmpeg without
  `+faststart`), so a whole-buffer walk is used when the blob is re-read. The caller prefers the container
  it already sniffed from a bounded head slice, so the whole file is not re-read in the very case where the
  whole-file allocation failed.
- **A sliced walk is not corruption.** `sliced` marks that `end` is only the end of the head slice. A box
  running past it may just be the `mdat` of a fine file, so it is noted as "not read, not necessarily
  truncated"; calling it corruption would be a false claim in the support report. An invalid declared size
  is reported in both cases. A 64-bit `largesize` (a >4 GiB `mdat`) is handled, or every following box
  would be misread.
- **Duration is the most load-bearing number.** A whole-file `decodeAudioData` costs memory proportional to
  the duration, and file size says nothing about it (bitrate varies tenfold). Without it the report cannot
  tell "codec unsupported" from "too long to fit in memory", which cost one support case several rounds.
  `mvhd` version 1 widens both times and the duration to 64 bits; a wrong offset yields a garbage
  duration, worse than none. The all-ones "unknown" sentinel of a fragmented or still-written mp4 reads as
  about 49 days and is left absent instead.
- **Channels and sample rate by plausibility, not allow-list.** A `VisualSampleEntry` overlaps the audio
  fields; a plausibility window (video reads 0 channels) tells them apart, so audio codecs nobody listed
  still work. The first plausible track wins, since `decodeAudioData` decodes only the first.
- **Codec truth from `esds`.** The object type separates "`mp4a`, looks fine" from xHE-AAC (AOT 42), which
  Chromium does not decode.
- **`MediaSource.isTypeSupported` is the codec probe.** A throwing probe counts as "no".
- **No file name, ever (C-3).** The report is pasted into a public issue. Only a dot-prefixed extension
  from a closed allowlist (`KNOWN_AUDIO_EXTENSIONS`) is reported, lowercased; an unknown real extension
  falls to "(no extension)", since size and duration still identify the file. An earlier shape check let a
  surname (`notes.Meier`) through as an extension, and `lastIndexOf('.')` alone returned a dotfile's whole
  name; hence the allowlist and `dotIndex > 0`.

`audio/audioDecode.ts` holds the coded failure taxonomy the report is attached to:

- **One code per distinct cause**, so a report can say whether the codec was missing, the container broken
  or the file too long: `AUDIO_EMPTY_FILE` (zero bytes, or a duration at or below zero),
  `AUDIO_DECODE_REJECTED` (container not opened, or no decoder for its codec, e.g. AC-3 or xHE-AAC),
  `AUDIO_NO_AUDIO_TRACK` (no audio track the demuxer surfaces) and `AUDIO_RANGE_READ_FAILED` (a Range
  failed part-way through, naming the Range). The set was pruned deliberately: the `AudioContext` codes
  cannot occur now that no context is opened, and the two read/empty codes were superseded by ones that say
  more.
- **Descriptions are English and not translated (owner's decision).** They are support text; a report that
  reads the same in every locale can be compared across users and pasted into an issue as-is. Only the
  headline above it is localised.
- **`details` is attached only when a `diagnose` collector was supplied**, so tests and callers that do not
  want the extra read get none.

## Rejected alternatives

- **`AudioDecoder.isConfigSupported()` (WebCodecs) as the codec probe**: it needs a full config that a
  failed decode never produced.
- **JSON output**: the report is pasted into an e-mail or chat by someone who cannot open a console, and
  it has to survive that trip readable.
- **A fourcc allow-list to tell audio from video sample entries**: the plausibility window above does the
  discriminating, so audio codecs nobody listed still work.
- **A shape-pattern check for the extension** (short, alphanumeric): nothing about its shape tells a short
  surname (`notes.Meier`) from a real extension; the closed allowlist can only emit known strings.
- **A header peek instead of a whole-buffer walk**: `moov` may sit at the end of the file.
- **Trusting `File.type`**: a remuxed track keeps its original codec, so the type can disagree with the
  bytes (see "Sniff the bytes").

## Enforced by

`audioDiagnostics.test.ts`. The real `MediaSource` and browser decode errors cannot run under Node and are a
manual milestone.

## Measure

A support report for a failed import shows container, codec tracks and duration without a follow-up
question, and contains no file name.
