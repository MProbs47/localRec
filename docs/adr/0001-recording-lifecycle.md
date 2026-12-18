# ADR-0001: The recording coordinator owns an explicit lifecycle phase, and App state projects from it

- **Status**: accepted
- **Date**: 2026-12-17

## Context and decision

The code cites ADR-0001 for this decision (`session/recordingCoordinator.ts`, and a comment in `App.test.tsx`);
the text below records what those comments state. `RecordingCoordinator` is the output and persistence
half of a Recording Session. Its `RecordingPhase` is `idle | starting | active | stopping | stopped`, and
App state projects from `phase` instead of tracking booleans of its own.

- **Guards.** `start()` is legal only from `idle` or `stopped`, `stop()` only from `active`. The phase flips
  synchronously, before the first `await`, so a re-entrant call is rejected rather than slipping through
  the gap. A second `stop()` is a no-op. `stopped` is distinct from `idle` for UI projection and allows a
  fresh `start()` (the coordinator is reused).
- **Start order.** The sink is opened first, because `showDirectoryPicker()` inside `createSink` must still
  see the user gesture. Every file opens `{ truncate: true }`: the base name is per Run (ADR-0003, "One base
  name per Run"), but two Runs in the same minute share it, so append mode would
  grow a recording onto the previous one, and `readRecordedAudio` would read back the wrong `.webm` (a
  demuxer reads only the first WebM document). The `.webm` writer exists only once a recorder started, so a
  transcript-only recording leaves no empty `.webm`. The Wake Lock is optional durability: a rejection is
  swallowed.
- **Failed start.** It undoes what was opened in reverse order, every step isolated so one failure neither
  skips the next nor replaces the start error, and ends in `idle` so the user can retry. Close failures
  there are not reported through `onPersistenceFailure`: R22 covers a running Recording, none ran, and the
  start error already reaches the caller.
- **Persistence failures are reported, never fatal (R22).** A refused audio chunk, segment write or writer
  close goes to `onPersistenceFailure` while it happens, and the coordinator keeps going.
- **Segment writes are serialized** on a non-rejecting chain, and `stop()` drains it before closing the
  writers: the worker's last `final` arrives during its own stop, and without the drain it loses the race
  against the writer close and the exports come out empty. The caller of `handleFinal` still gets its own
  write's result. A `final` after `stop()` is dropped.
- **Stop settles always.** Each writer close and the Wake Lock stop are guarded individually, so a rejecting
  close cannot leave the phase at `stopping` and brick the record button. The session store is flushed
  before `closeSession`; if that fails there is deliberately no retry, so the session stays `active` and
  `recovery.ts` surfaces it as a crash candidate next launch.
- **The sink outlives `stop()`** and is replaced by the next `start()`, so the post-hoc annotate stage
  writes the speaker-labeled `-sprecher.*` files to the same folder without a second picker.
  `readRecordedAudio` reads the recording back from the `.webm` file, keeping it off the heap; only after
  `stop()` has resolved, because the writers commit on close.

## Rejected alternatives

None are written in the comments.

## Enforced by

`recordingCoordinator.test.ts` (fakes for the sink, recorder and store). The real recorder, OPFS and the
folder picker cannot run under Vitest and stay a hand test.

## Measure

`stop()` waits up to 1 s for the recorder's end (its `stop` event, after the final chunk), then drains the
`.webm` writes, which run one after another in arrival order, then closes the file. A chunk arriving after
that bound is dropped without a failure report (#79).
