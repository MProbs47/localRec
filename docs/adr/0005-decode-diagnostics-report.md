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
- **Sniff the first bytes, not `File.type`.** A remuxed track keeps its original codec, so the type can
  disagree with the container. `sniffContainer` reads only the magic bytes (and the brand of an mp4); the
  caller (`sniffContainerHead`) always passes it a bounded head slice, so the whole file is never read in
  the very case where reading it may have just failed.
- **Codec, duration, channels and sample rate come from the reader.** mediabunny has already parsed the
  track when a file opens, so the reader puts `reader reports codec …` and `reader reports duration …,
  … channels, … Hz` into the report notes. An earlier hand-written MP4 box walk (`stsd`, `esds`, `mvhd`)
  duplicated those facts to serve a whole-file `decodeAudioData` whose memory scaled with duration;
  ADR-0004 removed that path, and the branch that re-read the file was unreachable in production (both
  callers pass `container`). The walk is gone. Accepted loss: the "moov missing or unreadable" hint for an
  mp4 mediabunny cannot open; such a report still names the container and brand and carries the demuxer's
  own error as the cause.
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
- **A hand-written MP4 box walk in the report**: it re-derived what the reader already knows (see above).
- **A shape-pattern check for the extension** (short, alphanumeric): nothing about its shape tells a short
  surname (`notes.Meier`) from a real extension; the closed allowlist can only emit known strings.
- **Trusting `File.type`**: a remuxed track keeps its original codec, so the type can disagree with the
  bytes (see "Sniff the first bytes").

## Enforced by

`audioDiagnostics.sniff.test.ts` and `fileRangeReader.reports.test.ts`. The real `MediaSource` and browser decode errors cannot run under Node and are a
manual milestone.

## Measure

A support report for a failed import shows container, codec and duration without a follow-up
question, and contains no file name.
