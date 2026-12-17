# TDD in this repo

When the `tdd` skill's red → green loop actually applies here, and which model runs the work.

## Which model, and where the independence comes from

The build chain is Matt Pocock's: `to-tickets → /implement → /code-review`, **one ticket per fresh
session**, context cleared between tickets. `/implement` drives `/tdd` inline, in a single context —
that tight loop is the point, and splitting it across two agents with separate contexts breaks it.

So the model is chosen **per session**, not per agent:

| Session | Model | Why |
| --- | --- | --- |
| Planning, seams, tickets, review | `opus` | Judgement about what the tests should assert |
| `/implement #N` | `sonnet` | The build |

Set it with `/model sonnet` before invoking `/implement`. A skill cannot do this for you — a skill is
text injected into the running session and switches nothing (checked 2026-08-11: no `SKILL.md` in the
`mattpocock` skill set carries a `model:` field).

The independent oracle does not come from a second model. It comes from the two things `tdd` and
`/code-review` already build in:

- **The test boundary is agreed before any code exists.** `/tdd` refuses to write a test at an
  unconfirmed boundary, so the agreement is with the owner, not with the implementer.
- **Review runs in a fresh session.** A session cannot honestly review the code it just wrote. Run
  `/mattpocock-skills:code-review` separately, against the commit the ticket branched from.

An earlier setup enforced this with two subagents (`code-worker` on Sonnet, `test-author` on Opus).
That was a second answer to a problem the chain already solves, and it cut the red → green loop in
half. `code-worker` is gone — its rules are now `CODING_STANDARDS.md`, which binds every session
rather than one subagent. `test-author` remains, reframed as an *independent second opinion in a
fresh context* — never as a step inside the loop.

## When TDD applies here — and when it does not

The `tdd` skill describes the red → green loop for **new behaviour**. Most of the work in flight is a
refactor under a behaviour-equality contract, where the loop is not merely unnecessary but wrong.

| Situation | Loop applies? | What the tests are |
| --- | --- | --- |
| New behaviour (a new error code, a new visible affordance) | **Yes** — red before green, one vertical slice at a time | The specification, written first |
| A move under a behaviour-equality contract | **No** | The **oracle**. It already passes and must keep passing, unchanged |
| A bug fix | Yes — the failing test reproduces the bug first | The reproduction |

Writing a failing test first for behaviour that already exists is not TDD; it is breaking the oracle.

### The skill is two layers — only one of them is conditional

`tdd` carries a **quality standard** and an **ordering rule**, and the table above only ever meant the
second one. Read as a blanket "don't use `/tdd` for a refactor", it does damage.

The quality standard — test at a public boundary and never at internals, no mocking of internal
collaborators, the expected value comes from an independent source, vertical slices rather than bulk —
applies to **every** test written in this repo, refactor or not. Nothing in a behaviour-equality
contract softens it.

The ordering rule is red before green. Its point is that the red is a **proof**: the test fails for the
reason you think it does, so the green that follows tells you your new code is what moved it. That
proof needs the behaviour to be genuinely absent.

### Two things can be absent, and the red means something different for each

| | Red means | The expectation comes from | A red *after* the module exists means |
| --- | --- | --- | --- |
| New behaviour | not built yet | the specification | write more code |
| A move to a new boundary | not at this address yet | today's observable behaviour | **stop** |

Both are legitimately written test-first. The DOM-free controller tests the plan requires *should* be
written before the controller exists and *should* go red — they are red because the module is missing,
not because the behaviour is.

What differs is where the expectation may come from, and that is the trap worth naming: in a move there
is no specification other than the running code. Derive the expected value by **reading the
implementation you are about to move** and you have written the skill's own tautology anti-pattern — the
test recomputes the expectation the way the code does, passes by construction, and cannot disagree with
a mistranslation. It is a mirror, not an oracle. Read it off the existing suite's assertions, the
documented call order, or the comment that states the invariant instead.

The last column is the one that bites: same colour, opposite instruction. Treat a move's late red as
"write more code" and you bend the implementation onto a test that was never an oracle.

The one case with no loop at all is the frozen suite. `frontend/src/App.test.tsx` is already green and is held
content-identical by the empty-diff gate; the only way to make it red is to edit an assertion, which is
the forbidden act itself.

Concretely for Plan 009b, where the units differ:

- **U3 (error channel), U4's `C-7` notices** — genuinely new behaviour. Red before green. Every
  `ProblemCode` needs a test that provokes it.
- **U2, U4, U5, U6** — moves. `frontend/src/App.test.tsx` stays content-identical (DoD 12) and there is an
  empty-diff gate from U2 on. New tests here are *additional* ones at the new module boundary (the
  DOM-free controller tests the plan requires), never edits to the existing suite. Write those
  test-first and let them go red — but take their expectations from today's behaviour, and read a red
  that survives the move as a stop, not as a work order.
- **Stop condition, plan-wide:** a red `frontend/src/App.test.tsx` after a slice means stop — never "adjust the
  test". This outranks any instinct the `tdd` skill might suggest.

## Splitting a test file

Owner decision, 2026-12-17: a test file over the file-length limit, and a `describe` callback over the
function-length limit, get split. A split is a **move** under the behaviour-equality contract, so the
suite stays the oracle and the loop above does not apply.

The convention:

- Sibling `describe` blocks created by a split keep the **identical title**, so every full test name
  stays byte-identical. (A new group of new tests gets its own title; this rule is about splitting
  existing blocks.)
- Shared fixtures and harness code live next to the tests they serve as `<subject>.harness.ts(x)`, inside `src` (when one subject needs more than one file, an optional part goes before `.harness`: `<subject>.<part>.harness.ts`, e.g. `.fakes.`, `.pass.`), so every gate sees them. `frontend/test-support/` is a protected gate folder and takes no ticket code.
- A long `it` may be cut into named helper steps; its assertions and its name stay.
- A split may change import paths and call syntax in tests — never an assertion, a test name, a datum
  or a mock.

This does not break "never edit a test to make code pass" (`CODING_STANDARDS.md`, Tests), and it is not
the frozen `frontend/src/App.test.tsx` case above: a split changes where a test lives, not what it
asserts, and no code is being bent onto it. For a split only, "content-identical" is replaced by the
three-part proof below; it is not an empty-diff gate. The two limits that force a split are the
file-length limit of `scripts/check-shape.py` (exceptions in `docs/shape-exceptions.toml`) and Biome's
`noExcessiveLinesPerFunction` (`maxLines: 50` in `frontend/biome.json`).

A split ticket is done only when **all three** hold. Run from `frontend/`, before the split and again
after it:

1. **The sorted list of full test names is identical.** `npx vitest list` prints one
   `path > describe > … > it` line per test; the path legitimately changes in a split, the names must not.

   ```bash
   npx vitest list | sed 's/^[^ ]* > //' | sort > /tmp/names-before.txt   # before
   npx vitest list | sed 's/^[^ ]* > //' | sort > /tmp/names-after.txt    # after
   diff /tmp/names-before.txt /tmp/names-after.txt                        # must print nothing
   ```

2. **The number of `expect(` is unchanged, and no test changed.** Tests only move between the affected
   files, so count over exactly those files (the original plus the new ones); this is the mechanical
   check:

   ```bash
   grep -ho "expect(" <affected files> | wc -l
   ```

   A sum does not prove that each test kept its assertions, so also review the split with
   `git diff --color-moved=zebra --color-moved-ws=allow-indentation-change`: every line inside an `it`
   must show as moved. A line that shows as added or removed inside an `it` is a change to a test and
   fails the proof; the only exceptions are import lines and the call syntax of a helper.

3. **Coverage is unchanged.** `npx vitest run --coverage` (the coverage step of `npm run check`) prints
   a four-line summary — Statements, Branches, Functions, Lines, each with its `( covered/total )`
   counts. Harness files inside `src` count toward coverage (`include: src/**`, only `*.test.*` is
   excluded), so totals shift when harness code moves into its own file. When no harness file is
   created or changed, equal totals are the proof. When a split creates harness files, the proof is
   identical sorted test names, an identical `expect(` count and coverage that stays above the
   thresholds. Excluding `*.harness.*` from coverage is the owner's decision (the config is a gate
   file).

## "Seam" means two different things — do not mix them

This is a live collision, and it will bite an agent that runs `/tdd` here without reading this.

- **`Seam` in `CONTEXT.md`** (the ubiquitous language) is a *domain* term: where two consecutive
  Ranges meet — the place a sentence can appear twice or break off. `CONTEXT.md` explicitly tells you
  to avoid "boundary" and "edge" for it.
- **"seam" in the `tdd` skill** is a *testing* term: the public interface you observe behaviour at.

They are unrelated. Rule: **only the domain meaning is ever written into a name** — a class, a test
title, a variable, a comment. When the `tdd` skill says "agree the seams under test", read it as
"agree the test boundaries" and name those after their module (`SessionController`, `DeviceScreen`),
never "seam". The plan documents use the German *Naht* for the architectural boundary; that word
stays in the plans and does not enter code.

**For Plan 009b the test boundaries are already agreed** — §7 fixes two levels (DOM-free controller
unit plus `App.test.tsx`). The `tdd` skill's "confirm the seams with the user before writing a test"
is therefore already satisfied for that plan. Do not re-open it.
