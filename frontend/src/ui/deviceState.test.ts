// Behaviour-equality suite for `projectDeviceState`/`canRecord`/
// `showsRestControls`. The centrepiece is a complete 4×5×2 = 40-row table
// over every (engineStatus, session.phase, recoveryOffered) combination.
//
// Each row's `expected` value is checked against the pre-refactor
// `d4692df:src/App.tsx`, NOT against the rule table in `deviceState.ts`'s own
// comments — otherwise the test would only be checking itself. Each row
// carries either the concrete pre-refactor line that produced that value
// ("reachable"), or an `'unreachable: ...'` string explaining why that exact
// combination cannot occur in the app today, so the value can only be
// derived mechanically from the (still-checkable) rule order.
//
// One row — `ready` / `finished` / `recoveryOffered: true` — is the single
// cell where the pre-refactor code and the rule order part ways. It was
// reachable then and is unreachable now, because this ticket's recovery
// arrival guard and one-shot latch close the race that reached it. The row
// carries the whole derivation; it is not quietly reclassified.

import { describe, expect, it } from "vitest";
import type { EngineStatus } from "../engine/engine";
import { canRecord, type DeviceState, projectDeviceState, showsRestControls } from "./deviceState";

type Phase = "idle" | "recording" | "processing" | "finished" | "failed";

interface Row {
  engineStatus: EngineStatus;
  phase: Phase;
  recoveryOffered: boolean;
  expected: DeviceState;
  /** Either a `d4692df:src/App.tsx` citation, or `'unreachable: <reason>'`. */
  source: string;
}

// ── engineStatus: 'failed' — unconditional, all 10 phase×recovery rows ─────
// d4692df:1007 sets `setDeviceState('error')` with no `prev` guard at all,
// inside the engine-status effect's `'failed'` branch — it overrides
// whatever `deviceState` held before, including `'recording'` and
// `'recovery'`. Reachable for every phase/recovery combination: nothing
// about that line depends on either.
const FAILED_ENGINE_ROWS: Row[] = (
  ["idle", "recording", "processing", "finished", "failed"] as Phase[]
).flatMap((phase) =>
  [false, true].map((recoveryOffered) => ({
    engineStatus: "failed" as const,
    phase,
    recoveryOffered,
    expected: "error" as const,
    source: "d4692df:1007 (setDeviceState('error'), unconditional, no `prev` guard)",
  })),
);

const ROWS: Row[] = [
  // ── engineStatus: 'absent' ──────────────────────────────────────────────
  {
    engineStatus: "absent",
    phase: "idle",
    recoveryOffered: false,
    expected: "idle",
    source:
      "d4692df:215 (useState<DeviceState>('idle'), the initial value) / :1423 (preModel 'idle' landing)",
  },
  {
    engineStatus: "absent",
    phase: "idle",
    recoveryOffered: true,
    expected: "recovery",
    source:
      "d4692df:1029 (setDeviceState(... : 'recovery') in the mount recovery-scan effect, which the effect's own comment says fires 'before all else, even while the model is still loading')",
  },
  {
    engineStatus: "absent",
    phase: "recording",
    recoveryOffered: false,
    expected: "recording",
    source:
      "unreachable: starting a recording requires deviceState already `ready` (engine already `ready`); engine status never regresses from `ready` back to `absent`",
  },
  {
    engineStatus: "absent",
    phase: "recording",
    recoveryOffered: true,
    expected: "recording",
    source: "unreachable: same engine-readiness precondition as the row above",
  },
  {
    engineStatus: "absent",
    phase: "processing",
    recoveryOffered: false,
    expected: "importing",
    source:
      "unreachable: `handleChooseImportFolder` (d4692df:873) is only reachable from `ImportView`, itself only rendered once deviceState is 'ready' (d4692df's `renderScreen` fallthrough), which requires the engine already `ready`; engine status never regresses to `absent`",
  },
  {
    engineStatus: "absent",
    phase: "processing",
    recoveryOffered: true,
    expected: "importing",
    source:
      "unreachable: same import-requires-ready precondition as the row above (recovery would also block reaching the import screen at all)",
  },
  {
    engineStatus: "absent",
    phase: "finished",
    recoveryOffered: false,
    expected: "idle",
    source:
      "d4692df:1421-1423 (`resolveRecovery`'s `preModel` fallback: recovering/discarding while the engine has not started loading yet lands on 'idle', not 'stopped' — the engine-not-ready check runs BEFORE the recovered/discarded landing is applied)",
  },
  {
    engineStatus: "absent",
    phase: "finished",
    recoveryOffered: true,
    expected: "recovery",
    source:
      "unreachable: the only path to `phase: 'finished'` while `recoveryOffered` is still true is a recording that raced past the recovery screen (d4692df:1031's guard only protects `prev === 'recording'`) and later stopped — but starting that recording itself requires the engine already `ready`, so `engineStatus: 'absent'` cannot co-occur here",
  },
  {
    engineStatus: "absent",
    phase: "failed",
    recoveryOffered: false,
    expected: "error",
    source:
      "unreachable: `phase: 'failed'` is import-exclusive (sessionController.ts's sole `phase: 'failed'` publish, at an import's read failure) and import requires the engine already `ready`; engine status never regresses to `absent`",
  },
  {
    engineStatus: "absent",
    phase: "failed",
    recoveryOffered: true,
    expected: "error",
    source:
      "unreachable: same reason as the row above, plus import cannot even start while recovery is offered",
  },

  // ── engineStatus: 'downloading' ─────────────────────────────────────────
  {
    engineStatus: "downloading",
    phase: "idle",
    recoveryOffered: false,
    expected: "downloading",
    source:
      "d4692df:997 (setDeviceState((prev) => (prev === 'idle' || prev === 'error') ? 'downloading' : prev) in the engine-status effect's 'downloading' branch)",
  },
  {
    engineStatus: "downloading",
    phase: "idle",
    recoveryOffered: true,
    expected: "recovery",
    source:
      "d4692df:1029, same as the 'absent'/'idle'/true row above — the recovery scan does not wait on engine status",
  },
  {
    engineStatus: "downloading",
    phase: "recording",
    recoveryOffered: false,
    expected: "recording",
    source: "unreachable: same engine-readiness precondition as the `absent`/`recording` rows",
  },
  {
    engineStatus: "downloading",
    phase: "recording",
    recoveryOffered: true,
    expected: "recording",
    source: "unreachable: same reason",
  },
  {
    engineStatus: "downloading",
    phase: "processing",
    recoveryOffered: false,
    expected: "importing",
    source:
      "unreachable: same import-requires-ready precondition as the `absent`/`processing` rows",
  },
  {
    engineStatus: "downloading",
    phase: "processing",
    recoveryOffered: true,
    expected: "importing",
    source: "unreachable: same reason",
  },
  {
    engineStatus: "downloading",
    phase: "finished",
    recoveryOffered: false,
    expected: "downloading",
    source:
      "d4692df:1421-1423 (`resolveRecovery`'s `preModel` fallback, the 'downloading' branch: a model load is in flight when the recovered/discarded session lands)",
  },
  {
    engineStatus: "downloading",
    phase: "finished",
    recoveryOffered: true,
    expected: "recovery",
    source:
      "unreachable: same reasoning as the `absent`/`finished`/true row — that race requires the engine already `ready`",
  },
  {
    engineStatus: "downloading",
    phase: "failed",
    recoveryOffered: false,
    expected: "error",
    source: "unreachable: same import-requires-ready precondition as the `absent`/`failed` rows",
  },
  {
    engineStatus: "downloading",
    phase: "failed",
    recoveryOffered: true,
    expected: "error",
    source: "unreachable: same reason",
  },

  // ── engineStatus: 'ready' ────────────────────────────────────────────────
  {
    engineStatus: "ready",
    phase: "idle",
    recoveryOffered: false,
    expected: "ready",
    source:
      "d4692df:995 (downloading→ready transition) / :1423 (`discard` landing='ready' with the engine already ready)",
  },
  {
    engineStatus: "ready",
    phase: "idle",
    recoveryOffered: true,
    expected: "recovery",
    source: "d4692df:1029, same recovery-scan effect as the other 'idle'/true rows",
  },
  {
    engineStatus: "ready",
    phase: "recording",
    recoveryOffered: false,
    expected: "recording",
    source:
      "d4692df:1216 (mic-path recording start) and :1389 (system-audio/meeting-path recording start)",
  },
  {
    // Named precedence case: rule 2 (recording) beats rule 5 (recovery).
    engineStatus: "ready",
    phase: "recording",
    recoveryOffered: true,
    expected: "recording",
    source:
      'd4692df:1031\'s own guard — "Never override an already-started recording" — is the pre-refactor code explicitly anticipating this exact race and choosing `recording` over `recovery`',
  },
  {
    engineStatus: "ready",
    phase: "processing",
    recoveryOffered: false,
    expected: "importing",
    source: "d4692df:727 (setDeviceState('importing') at the top of processAudioBlob)",
  },
  {
    engineStatus: "ready",
    phase: "processing",
    recoveryOffered: true,
    expected: "importing",
    source:
      "unreachable: no code path holds `recoveryOffered: true` while an import runs — the crash-candidate scan (d4692df:1013-1029) is a fast local lookup that settles well before the model finishes downloading and the user picks an import folder, and (unlike the recording case) d4692df:1031's guard only excludes `prev === 'recording'`, so it protects nothing here; the race is not anticipated anywhere in the pre-refactor code",
  },
  {
    engineStatus: "ready",
    phase: "finished",
    recoveryOffered: false,
    expected: "stopped",
    source:
      "d4692df:772, :1264, :1270 (setDeviceState('stopped'), unconditional, at the end of the recording-stop and import-finish paths) / :1423 (`recover` landing='stopped' with the engine already ready)",
  },
  {
    // The one cell where the pre-refactor code and the rule order genuinely
    // part ways — and the reason the recovery rules were rewritten alongside
    // this projection. PRE-REFACTOR it was reachable: a recording could race
    // past the recovery screen (d4692df:1031 guards only `prev ===
    // 'recording'`), run to completion, and stop, at which point
    // d4692df:772/:1264/:1270 set `'stopped'` unconditionally — no recovery
    // guard there either. So the old code showed `'stopped'`, while rule 5
    // before rule 8 yields `'recovery'`.
    //
    // AFTER this ticket the combination cannot occur at all. The offer is
    // only ever landed while `controller.getSnapshot().phase === 'idle'`
    // (arrival guard, `App.tsx`'s mount scan) and never after a first
    // start/import has been dispatched (one-shot latch, `recoveryConsumedRef`)
    // — and while the offer stands, `deviceState` is `'recovery'`, which
    // `canRecord` refuses, so no recording can begin under it. There is no
    // path left from an offered recovery to `phase: 'finished'`.
    //
    // The expectation therefore records the rule table's mechanical result,
    // NOT the old `'stopped'`: for an unreachable cell the projection still
    // has to be total, and bending the rule order to match a race that no
    // longer exists would cost rule 5's precedence over rule 8 everywhere
    // else. Kept visible rather than quietly reclassified.
    engineStatus: "ready",
    phase: "finished",
    recoveryOffered: true,
    expected: "recovery",
    source:
      "unreachable (only after this ticket): pre-refactor this cell was reachable and showed 'stopped' (d4692df:772/:1264/:1270, unconditional, no recovery guard) after a recording raced past d4692df:1031's guard and stopped; the arrival guard plus the one-shot latch now close that race, and the rule-5-before-rule-8 order yields 'recovery' for the cell that remains",
  },
  {
    engineStatus: "ready",
    phase: "failed",
    recoveryOffered: false,
    expected: "error",
    source: "d4692df:824 (setDeviceState('error') in processAudioBlob's catch)",
  },
  {
    engineStatus: "ready",
    phase: "failed",
    recoveryOffered: true,
    expected: "error",
    source:
      "unreachable: same reasoning as the 'ready'/'processing'/true row — no code path holds `recoveryOffered: true` into an import failure",
  },

  ...FAILED_ENGINE_ROWS,
];

describe("projectDeviceState", () => {
  it("covers all 4 engineStatus × 5 phase × 2 recoveryOffered combinations", () => {
    expect(ROWS).toHaveLength(40);
  });

  it.each(
    ROWS.map(
      (row) =>
        [`${row.engineStatus}/${row.phase}/recoveryOffered=${row.recoveryOffered}`, row] as const,
    ),
  )("%s -> %s", (_label, row) => {
    const result = projectDeviceState({
      engineStatus: row.engineStatus,
      session: { phase: row.phase },
      recoveryOffered: row.recoveryOffered,
    });
    expect(result).toBe(row.expected);
  });

  describe("precedence", () => {
    it("a failed engine beats a recording phase (rule 1 beats rule 2)", () => {
      expect(
        projectDeviceState({
          engineStatus: "failed",
          session: { phase: "recording" },
          recoveryOffered: false,
        }),
      ).toBe("error");
    });

    it("a recording phase beats an offered recovery (rule 2 beats rule 5)", () => {
      expect(
        projectDeviceState({
          engineStatus: "ready",
          session: { phase: "recording" },
          recoveryOffered: true,
        }),
      ).toBe("recording");
    });

    it("an absent/downloading engine beats a finished phase (rules 6/7 beat rule 8)", () => {
      expect(
        projectDeviceState({
          engineStatus: "absent",
          session: { phase: "finished" },
          recoveryOffered: false,
        }),
      ).toBe("idle");
    });
  });
});

describe("canRecord", () => {
  const cases: Array<[DeviceState, boolean, boolean, boolean]> = [
    // deviceState, recording, outputChosen, expected
    ["idle", false, false, false],
    ["idle", false, true, false],
    ["downloading", false, true, false],
    ["recovery", false, true, false],
    ["error", false, true, false],
    ["importing", false, true, false],
    ["ready", false, false, false],
    ["ready", false, true, true],
    ["ready", true, false, true],
    ["stopped", false, false, false],
    ["stopped", false, true, true],
    ["stopped", true, false, true],
    ["recording", true, false, true],
    ["recording", true, true, true],
    // Synthetic-only: `recording` is normally `deviceState === 'recording'` in
    // the caller, so this combination does not occur in practice, but the
    // bare expression itself requires `recording || outputChosen` to be true.
    ["recording", false, false, false],
  ];

  it.each(cases)(
    "deviceState=%s recording=%s outputChosen=%s -> %s",
    (deviceState, recording, outputChosen, expected) => {
      expect(canRecord({ deviceState, recording, outputChosen })).toBe(expected);
    },
  );
});

describe("showsRestControls", () => {
  const cases: Array<[DeviceState, boolean]> = [
    ["idle", true],
    ["ready", true],
    ["stopped", true],
    ["downloading", false],
    ["recording", false],
    ["recovery", false],
    ["error", false],
    ["importing", false],
  ];

  it.each(cases)("%s -> %s", (deviceState, expected) => {
    expect(showsRestControls(deviceState)).toBe(expected);
  });
});
