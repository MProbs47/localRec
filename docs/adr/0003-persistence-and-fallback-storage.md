# ADR-0003: Output goes through a `FileSink`, chosen by feature detection, with a commit-window writer and an OPFS fallback

- **Status**: accepted
- **Date**: 2026-12-17

## Context and decision

The `.txt`, `.srt` and `.webm` writers append bytes through `output/fileSink.ts` without knowing where they
land. The file written through the sink is the only durable copy of the recording. What the file header
states:

- **Two sinks, no user switch (KTD7).** `FileSystemAccessSink` (File System Access, live-mirrored to a
  chosen folder) where `showDirectoryPicker` exists, else `FallbackSink` (OPFS on the main thread, offered
  back as `Blob`s for a save-as at the end). OPFS `createSyncAccessHandle()` exists only in a dedicated
  Worker, so the fallback reuses the same `createWritable()` writer instead of a second write path. The
  picker is called with `mode: "readwrite"`: without it the first write asks for permission implicitly and
  needs fresh user activation, which a slow import's decode step can outlast.
- **Commit window, not per append.** `createWritable({ keepExistingData: true })` copies the whole existing
  file on every open, so reopening per `append()` is O(n²) over a multi-hour `.webm`. One writable stays
  open per window, each append is written at a tracked position, and the window commits after
  `maxAppendsPerCommit` appends or `maxCommitIntervalMs` (defaults 8 and 10 s, starting guesses and a
  hardware-milestone tuning point). A crash can lose at most the current window: the accepted price of
  staying callable from the main thread.
- **Permission revoked mid-session (R7): no data loss.** A failed write or window close reroutes the file
  to a lazily created `FallbackSink` shared by the whole instance. Committed windows stay in the real file;
  the uncommitted window is replayed from an in-memory buffer. `FallbackSink` has nowhere further to go,
  so its failures propagate.
- **Truncate on open.** Output names are fixed, so a second recording would concatenate onto the previous
  one, fatal for `.webm`. `openFile(name, { truncate: true })` empties the file first, in both sinks. On
  degrade, the first degrade of a name in one sink instance truncates (OPFS survives reloads and may hold
  a stale file); a second degrade of the same name replays onto its own earlier degrade and appends.
- **`readFile` fails loudly.** It rejects for a missing file instead of returning `null` or an empty blob:
  a silent miss would send the caller back to keeping the recording in memory, or hand back a truncated
  recording that looks valid. For a file that degraded, the bytes are split (folder: whole head, no tail;
  fallback: only the replayed tail), so it returns folder then fallback concatenated. `NotFoundError` is
  recognized by `.name`, not `instanceof DOMException`, and counts as "this source has nothing"; any other
  error propagates. `FallbackSink.hasFile` answers without opening, because the opener creates on miss.
- **No handle persistence across a reload.** The chosen directory handle lives in memory only; every page
  load re-prompts "Ordner wählen" ("choose folder").
- **Wipe.** `deleteFallbackArtifacts` deletes the fixed set of fallback names at the OPFS root, quietly
  when OPFS is absent. Its base name `transkript` is duplicated from `recordingCoordinator.ts`, not
  imported (see `docs/review-flaggen.md`), and must stay in sync.

## Rejected alternatives

- **A per-append reopen**: O(n²) copying, above.
- **A user toggle between the sinks**: KTD7.
- **A sync-access-handle fallback**: needs a Worker.

## Enforced by

`fileSink.test.ts` with in-memory fakes. Real OPFS throughput and crash behaviour, and the real folder
picker, cannot run under Node and are a manual milestone.

## Measure

Hand test on Chromium desktop: revoke the folder permission mid-recording and confirm the rerouted file
decodes from byte 0. The two commit-window defaults are re-tuned from a real multi-hour run.
