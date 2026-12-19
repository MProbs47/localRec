# ADR-0012: The device screen is a pure, ordered projection of engine status, session phase and the recovery offer

- **Status**: accepted
- **Date**: 2026-12-17

## Context and decision

`ui/deviceState.ts` derives the `DeviceState` that `ui/DeviceScreen.tsx` dispatches on. What their comments
state:

- **Eight states, one meaning each.** `idle` is the pre-download landing: the model load is
  user-initiated, nothing is fetched automatically. `downloading` is the load in progress; `error` is a
  display variant of it. `stopped` doubles as the post-recording AND post-import finalize screen, since both
  are the same domain fact (a finished transcription, ready to display). `importing` is the decode and
  batch-transcribe progress screen of the file-import path.
- **A projection, derived on every render** from three independent facts: engine load status, session
  phase, and whether a crash-recovery candidate has been offered. The derivation is an ordered list of
  rules, first match wins; the ORDER is the semantics, not just each condition:
  1. A failed engine always wins, even over a live recording or an open recovery offer.
  2. A recording in progress beats everything below it, including an offered recovery.
  3. A running transcription pipeline (import decode/transcribe) is `importing`.
  4. Phase `failed` is an import that could not be read and is import-exclusive (the sole
     `phase: 'failed'` publish in `sessionController.ts`).
  5. A crash-recoverable session found at mount is offered before all else, even while the model is still
     downloading.
  6. No model loaded and nothing above overrode it: `idle`.
  7. Model download in flight: `downloading`.
  8. A finished phase, recording or import alike: `stopped`.
  9. Otherwise (engine ready, nothing running, nothing to show): the record/import/meeting landing, `ready`.
- **Two derived predicates share the module.** `canRecord`: the control is usable while already recording
  or once a folder is chosen (folder-first rule, KTD-M6). `showsRestControls`: the footer's rest controls
  show for exactly `idle`, `ready` and `stopped`, because a download, recording, import or recovery must
  not be interrupted by a reload. Speaker detection is not a device state, so `StageView` adds the one
  further guard itself: no rest controls while `annotation.status` is `running` (#98).
- **`DeviceScreen` dispatches directly** on `deviceState`/`mode`, which `App` owns; each screen gets only
  its own props, with no pass-through wrapper. It is deliberately NOT wrapped in `React.memo`: App's locale
  re-render invariant requires every locale switch to reach every mounted `t()` call, and a memo would
  silently stop that for whichever branch is on screen.
- **A denied microphone gets one dedicated screen in every mode that acquires one** (record and meeting),
  checked before the mode dispatch so meeting mode cannot bypass it (ticket #12: one screen, no per-mode
  special case). This also short-circuits import mode, which is safe only because `ModeToggle`'s `onChange`
  clears the flag on every mode switch; that clear is load-bearing.
- **No interim tier while recording.** Whisper has none (KTD-W2), so only the finalized log is shown.

## Rejected alternatives

None recorded in the code.

## Enforced by

`deviceState.test.ts` covers all 4 engine statuses × 5 phases × 2 recovery flags and the precedence pairs
(rule 1 over 2, 2 over 5, 6/7 over 8). `DeviceScreen.test.tsx` covers the mic-denied constraint: "mode=meeting &
micDenied renders MicDeniedScreen, same as record mode (ticket #12)" and "order: micDenied=true AND
!hasOutputTarget still renders MicDeniedScreen (mic check wins)". Not enforced by a test: the no-`React.memo`
rule and `ModeToggle`'s flag clear on every mode switch; they live as comments at the code.

## Measure

None recorded in the code.
