# Spec: Diagnostics Journal

- **Status**: draft
- **Date**: 2026-12-17

## Problem

Ten `console` calls (rows 1, 4, 5, 6, 8, 9, 18, 21, 22, 23 of the analysis in #10) are the only trace of
field faults that are not Problems: a dropped Problem, a rejected PCM chunk, a skipped live window, a model
cache that refused to store, an escaped worker error, and the speaker-pass numbers. On a user's machine the
console is unreachable (DevTools is often policy-blocked), so a bug report cannot carry them. The owner
decided in #16 to keep them as a Diagnostics Journal (term in `CONTEXT.md`; reasoning in
`docs/adr/0002-diagnostics-journal.md`). Implemented by #44, #45 and #46.

## Solution from the user's point of view

Nothing new appears on screen. When a user copies the existing report from a Problem, it ends with an extra
section: the last things the app noticed before the fault, in order, each with a code, a short technical
note and how long after the journal was created (at app start-up) it happened. A report without such entries looks exactly as today.

## Acceptance criteria

Each criterion is testable and becomes a test. Wording below fixes the contract; names of types and
functions are left to the implementing ticket.

### Entry and clock

1. An entry has exactly three parts: `code` (one value of the closed list below), `detail` (a short
   single-line string, possibly empty) and `offsetMs` (a non-negative integer).
2. "Start" is the creation of the journal instance on the main thread; `offsetMs` is the main-thread
   monotonic clock (`performance.now()`) at the moment `append` is called, minus its value at creation,
   rounded down. The code base can supply no common clock across workers (each worker has its own time
   origin), so worker entries are stamped on receipt, never by the worker. A test with an injected clock
   shows the offset is the difference of two clock readings and never negative.
3. Appending a `code` outside the closed list is rejected (not stored, no throw into the caller's path).

### Bound and drop rule

4. The journal holds at most 200 entries. Appending the 201st removes the oldest; the newest 200 remain in
   append order. After any number of appends, the read-out has length `min(n, 200)`.
5. The journal is in memory only: it writes to no storage (no IndexedDB, OPFS, localStorage, Cache) and is
   gone on reload. Justification: nothing in the existing code forces persistence (the report is copied in
   the same page life as the fault), and persisting adds a second store holding diagnostics data that the
   privacy rule below would also have to police. A fault that kills the page loses its journal; accepted.
6. The journal is an instance created and injected, never a module-level singleton, so a test can create a
   fresh one (#44 rule). One way to add an entry, one way to read all entries (oldest first).

### Report section

7. The report (`formatProblemReport`) gets the entries as an optional input. When there is at least one
   entry, the report ends with a section headed `--- diagnostics journal ---`, after the `--- audio ---`
   appendix when that is present, one line per entry in append order, formatted `+<offsetMs>ms <code> <detail>`
   (no trailing space when `detail` is empty).
8. When there are no entries (or none is passed) the report is byte-identical to today's. Existing report
   tests stay unchanged.
9. The journal contributes only to the report text; it is not rendered anywhere else.

### Workers

10. Each worker can post one message type to the main thread carrying `code` and `detail` only (no
    timestamp, no object, no `Error`: structured-clone-safe strings). The main thread appends it through the
    same one way as any other entry. Name of the type: chosen by #46 (recommendation: `diagnostic`).
11. The transcription worker already sends `final` messages on the raw channel beside Comlink; the
    diarization worker has only the Comlink channel today. The contract is the same for both; the
    carrier for the diarization worker (a raw message beside Comlink, as the transcription worker does) is
    #46's decision.
12. A message of the new type with a `code` outside the closed list, or without a string `detail`, is
    ignored; a message of any other unknown type is ignored as today. Transcript message handling is
    unchanged.

### Privacy

13. An entry never holds transcript text, audio, a file name or a path. Enforced at the single `append`
    (not at each caller, not trusted from a worker): `detail` is normalized before it is stored.
14. Normalization is applied per whitespace-separated token of `detail`, after whitespace is collapsed.
    Each token goes through `fileAndPosition` (`ErrorBoundary.tsx`), so a location keeps at most
    `file:line:column`. If the token then still shows a directory or URL (contains `/` or `\`), the detail
    is CUT there: this token and everything after it is dropped (a path with spaces would otherwise leave
    part of a file name behind). Otherwise, if the token is a bare file name (it ends in a dot plus an
    extension of 1-5 alphanumerics containing at least one letter, and is not a `file:line:column` source
    location), that token alone is dropped and the scan continues. Decimal numbers such as `12.5` stay, and
    so does a shortened source location such as `cache.js:4:2`. The remaining tokens are joined with single
    spaces and cut to 200 characters. Fail closed, but never wholesale: a detail is not emptied because one
    token was dropped. Library error messages (cache, fetch, ONNX, Whisper) pass this rule too. What is
    shared with the crash report is `fileAndPosition` plus the path/URL check (`showsPathOrUrl`), extracted
    to one implementation. `withoutPaths` stays as it is: it works on whole stack-frame lines
    (`at Name (loc)`, `Name@loc`) and returns an empty string for free text, so it is not applied to
    `detail`. The crash report's output and its tests stay unchanged.
15. `detail` is a single line (line breaks collapsed) and at most 200 characters; longer text is cut.
    (The number is a recommendation; #44 may adjust it with a reason. It is a bound, not a quality filter.)
16. Tests (at `append` and in the report), each with its own input: a `detail` containing a POSIX path, a
    Windows path, an `https://` URL, an `http://localhost` URL, a `blob:` URL and a `file:` URL is cut at that
    token and leaves none of `/`, `\`, `://` in the stored `detail` or in the report. Stored values:
    `cannot read /home/someone/recordings/talk.webm now` is `cannot read`; `Failed to fetch https://h/a.onnx`
    is `Failed to fetch`; `GET http://localhost:5173/models/a.onnx refused` is `GET`;
    `revoked blob:https://h/0f1e-22 early` is `revoked`; the path with spaces
    `cannot read /home/someone/My Talk Final.webm` is `cannot read`. A location is kept shortened, with the
    words after it: `threw at Name.tsx?v=1:19:17 twice` is `threw at Name.tsx:19:17 twice`, and in the
    report `failed in /opt/app/cache.js:4:2 during put https://h/models/a.onnx` ends in
    `failed in cache.js:4:2 during put`. A bare file name is dropped and the words around it stay:
    `could not open talk.webm twice` is `could not open twice`. Decimal numbers stay:
    `kept 12.5 of 30.25 s` is unchanged. A string with a line break and more than 200 characters is stored
    as one line of exactly 200 characters.
17. Producers pass only what the table below allows. In particular no producer passes the PCM chunk, a
    segment's `text`, a `File` name, or the model URL: the model-cache warnings carry a URL today, so their
    entries carry the code (which names the path) and the shortened error, never the warning's text.

18. (Assigned to #46.) The five strings of the i18n key `stopped.detectionUnavailable`
    (`frontend/src/i18n/strings.{en,de,fr,it,es}.ts`, shown by `StoppedScreen.tsx` when the speaker pass was
    skipped) no longer say that details are in the browser console: after #46 the console holds nothing
    about that failure. This edits the existing strings; it adds no key. Today the English text ends "Details
    in the browser console." and the German text "Details in der Browser-Konsole."; the French, Italian and
    Spanish texts say the same. A test asserts that none of the five contains the word console (or its
    translation) any more.

## The closed list of codes

Verified against the current code (`grep -rn "console\." frontend/src --include=*.ts --include=*.tsx`, test
files excluded): exactly ten production call sites, as in the analysis. Line numbers have moved by two in
`engine.ts` (analysis: 359 and 411; now 357 and 409); nothing else differs. Row 18 is one call site that
stands for three warning paths, so ten rows give twelve codes. The two `console` words left in
`ortModelCache.ts:58` and `strings.en.ts:168` are a comment and a user-facing string, not calls.

| Row | Site (today) | What it reports today | Code | Detail (after normalization) |
|---|---|---|---|---|
| 1 | `App.tsx:109`, `reportProblem`, `console.warn` | every Problem handed to the UI, including one the single-slot line drops | `PROBLEM_REPORTED` | the Problem's code, then its `detail` if any |
| 4 | `diarization/diarization.worker.ts:244`, `console.error` | uncaught error in the diarization worker | `DIARIZATION_WORKER_ERROR` | the event message |
| 5 | `diarization/diarization.worker.ts:248`, `console.error` | unhandled rejection in the diarization worker | `DIARIZATION_WORKER_REJECTION` | message of the reason, or its string form |
| 6 | `diarization/diarize.ts:223`, `console.info`, in `onDiagnostics` | success-path numbers of the speaker pass | `SPEAKER_PASS_STATS` | segments, reliable, known speaker count (or `auto`), phase-1 and kept durations in seconds; numbers only |
| 8 | `engine/engine.ts:357`, `console.error` | worker rejected a PCM chunk; logged once per live session | `PCM_CHUNK_REJECTED` | message of the rejection; never the chunk |
| 9 | `engine/engine.ts:409`, `console.info` | optional diarization model prefetch failed | `MODEL_PREFETCH_FAILED` | message of the rejection |
| 18 | `storage/ortModelCache.ts:79`, default of the `warn` port, `console.warn` | cache could not be opened | `MODEL_CACHE_UNAVAILABLE` | shortened error message |
| 18 | same site | cached entry unreadable, model downloaded again | `MODEL_CACHE_ENTRY_UNREADABLE` | shortened error message |
| 18 | same site | `put` refused, offline promise broken for the next run | `MODEL_CACHE_STORE_REFUSED` | shortened error message |
| 21 | `worker/transcription.worker.ts:126`, `console.error` | one live window failed and was skipped | `LIVE_WINDOW_SKIPPED` | message of the error |
| 22 | `worker/transcription.worker.ts:175`, `console.error` | uncaught error in the transcription worker | `TRANSCRIPTION_WORKER_ERROR` | the event message |
| 23 | `worker/transcription.worker.ts:179`, `console.error` | unhandled rejection in the transcription worker | `TRANSCRIPTION_WORKER_REJECTION` | message of the reason, or its string form |

Codes are stable once shipped and never renamed, like Problem codes. The list is closed: a new code is a
spec change. Codes live next to the journal and are not `ProblemCode`s; there is no severity and no i18n
(English only, support text).

## Which ticket implements what

- **#44**: the journal (entry, bound, drop rule, normalization including the shared shortening, the closed
  code type, the clock), the report section and its optional input to `formatProblemReport`. No consumer.
- **#45**: rows 1, 8, 9 on the main thread, with the two tests that assert on console output restated
  against the journal. Row 6: see the open points.
- **#46**: the one worker message type for both workers, the receiving side in the Engine, rows 4, 5, 21,
  22, 23, the injected `warn` port for row 18 (three codes), and criterion 18 (the five strings). After
  it, `noConsole` reports nothing.

## Out of scope

- An entry point to the report without a Problem: see open point 1.
- Persisting the journal; sending it anywhere; showing it in the UI.
- The other fourteen console calls of #10 and the Vite build line (rows 2, 3, 7, 10-17, 19, 20, 24).
- New Problem codes, new i18n keys (the edit of the five existing `stopped.detectionUnavailable` strings is criterion 18), changing any Problem's severity.
- Deduplicating repeated entries.

## Open points

1. **Report without a Problem (follow-up, not part of #43-#46).** Today the report is reachable only when a
   degraded or fatal Problem is shown (`RunStatus` for `degraded`, `ErrorScreen` for fatal, the
   `ErrorBoundary` for `APP_CRASHED`). The speaker-pass numbers (row 6) concern runs that end without a
   Problem, so they are recorded but unreachable until a Problem happens to occur. Owner decision
   (2026-12-17): a copy-report entry point without a Problem (for example the info view) is a separate
   follow-up ticket. Recommendation: open it once the journal is in; the entry point builds the report from
   the journal alone, so it needs a Problem-less report head (build, browser, journal). The same entry point must
   also make the report reachable from the speaker-detection-unavailable case: `DIARIZATION_SKIPPED` is
   shown only on the stopped screen (`StoppedScreen.tsx`, via the speaker-unavailable slot, excluded from
   the `RunStatus` line in `diagnostics/problem.ts`), and there is no copy-report button there
   (`formatProblemReport` is used only by `RunStatus` for degraded Problems, `FirstRunScreens` and
   `ErrorBoundary`). Until the follow-up exists, the entries of row 6 and of that skipped speaker pass are
   recorded but unreachable for the user, unless a reportable Problem happens to occur later; this is
   accepted.
2. **Row 6 carrier.** `finish()` returns only the timeline through the worker RPC, so the numbers reach the
   main thread only via the worker message of #46 or an extended return value. Recommendation: use the
   worker message (#46) and move row 6 there; #45 then holds rows 1, 8, 9. #45's text allows this move.
3. **Who owns the journal instance.** The `ErrorBoundary` wraps `App` in `main.tsx` while `App` builds the
   Engine. For the crash report to include entries, the instance must exist above both. Recommendation:
   create it in `main.tsx` (or the closest common owner) and pass it down; if #44 finds that too invasive,
   the crash report keeps its current form in this series and the gap is recorded in #44.
4. **Row 1 and dropped Problems.** The entry cannot say whether the line dropped the Problem (that is
   decided inside a state updater). Recommendation: do not try; the entry records every reported Problem.
5. **Row 18, three codes or one.** The recommendation above is three, because "store refused" is the one that
   breaks the offline promise and should be findable by code.
6. **Flooding.** A failing live session can append `LIVE_WINDOW_SKIPPED` on every window and push older
   entries out of the 200. Recommendation: accept in this series (the bound is the owner's fixed rule);
   revisit only if a real report shows the loss.
7. **Detail length.** 200 characters is a recommendation (criterion 15).
8. **Known limit of the privacy rule.** A relative path whose first segment contains a space
   (`My Docs/talk.webm`) leaves the words before the first separator (`My`), because the cut happens at the
   token that shows `/`. A file name without an extension is not recognized as a file name. Producers
   therefore still must not pass user paths or names (criterion 17).

## Affected ADRs and risks

- New: `docs/adr/0002-diagnostics-journal.md`. The number 0001 is skipped on purpose: `ADR-0001` is still
  cited in the code with another meaning (`docs/agents/domain.md`).
- Risk, privacy: library error messages carry paths and URLs. Mitigation: normalization at the single
  `append` plus criteria 13-17.
- Risk, not verifiable in the container: whether a real worker delivers its messages and what an unhandled
  rejection looks like per browser. Goes to the owner's browser check (#46).
