# ADR-0002: Field faults that are not Problems go into a bounded in-memory Diagnostics Journal, read only in the copied report

- **Status**: accepted
- **Date**: 2026-12-17

## Context and decision

Ten `console` calls are the only trace of faults that are not Problems (analysis in #10, decision in #16),
and a user cannot reach the console. The owner decided on 2026-12-17: keep them as entries of a Diagnostics
Journal. An entry is a code from a closed list, a short technical detail and a time offset; the journal
holds at most 200 entries and drops the oldest; it lives in memory only; it appears solely as a section of
the copy-paste report; entries never hold transcript text, audio, a file name or a path. Both workers reach
it through one message type. The contract is in `docs/specs/diagnostics-journal.md`. (ADR-0001 is skipped
on purpose: that number is already cited in the code with another meaning.)

## Rejected alternatives

- **New Problem codes for each event** (#16): a Problem is shown to the user and must have a severity, copy
  in five languages and a surface; these events need none of that, and "every entry has a real call site
  that produces a user-visible outcome" would no longer hold.
- **Per-case routing, the other two parts** (#16): a return channel for the speaker-pass numbers would
  widen the worker RPC result for a diagnostic that no caller acts on, and a callback for the cache warning
  would add a new parameter along every path to the cache; both would be two more features that carry one
  fact each, where the journal carries all ten through one path.
- **Deleting the calls** (#16): seven of the ten are LOST in the analysis (nothing else carries them); the
  "put refused" warning is the failure the model cache was written to make loud.
- **Keeping `console` as is**: unreachable for users, and `noConsole` stays red.
- **Persisting the journal**: a second store of diagnostics data under the same privacy rule, with no
  need shown; the report is copied in the page life of the fault.

## Enforced by

Tests in #44 to #46 (the bound, the privacy normalisation, the report section, the worker message); the
`noConsole` lint rule, which reports nothing once #46 is done.

## Measure

A field report that follows a worker fault or a skipped window contains the matching entry, without the
reporter opening DevTools; `noConsole` is clean; no report has shown a path, URL or file name from an entry.
