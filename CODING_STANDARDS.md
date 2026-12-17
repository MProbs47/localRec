# Coding Standards

How localRec writes code. These rules bind every session, whichever skill is driving.

`CONTEXT.md` is the ubiquitous language and the decision record — use its words in names, and cite the
decision codes the surrounding comments cite. `docs/agents/tdd.md` covers when the red → green loop
applies here.

## Language

- **The codebase is English-only.** Code, comments, test names, documentation.
- The one exception: a quoted German screen label may appear in a comment or test name when followed
  by an English gloss in parentheses, for example `«Ordner wählen» ("choose folder")`. Straight quotes
  around the label are fine too, e.g. `"Sprecher erkennen" ("identify speakers")`.
- German UI strings a test *asserts on* (`getByText`, `toBe`, fixtures from `strings.de.ts`) are data,
  not prose, and are untouched by this rule.
- **Commit messages are English** — a value-communicating subject line, no issue numbers; see
  `docs/agents/issue-tracker.md`.
- **Issues are German.** The tracker is the owner's conversation with the agents, and the owner writes
  German; agents answer in kind. Nothing from the tracker is quoted into code without translating it.
- German also belongs in the user-facing strings in `frontend/src/i18n/strings.de.ts`.

## Tests

- **A red test is a finding, not an obstacle.** Never edit a test to make code pass. If a test goes
  red, stop and report which one and why.
- Under a **behaviour-equality contract** this is absolute: the existing suite is the oracle the work
  is measured against, and it stays content-identical.
- Splitting an oversized test file is the one sanctioned restructuring: it may move tests and change
  import paths and call syntax, never an assertion, a test name, a datum or a mock. It is proven by
  the recipe in `docs/agents/tdd.md` ("Splitting a test file").
- A test verifies behaviour through a **public interface**, so it survives a refactor.
- Its expected value comes from an **independent source** — a known-good literal, a worked example,
  the existing suite's assertions. Never recompute the expectation the way the code does.
- One test, one slice. No mocking of internal collaborators, no assertions through a side channel.
- If a change has no observable behaviour to assert, say so. A test written to raise a number is worse
  than no test.

## Verification

Before a commit, in this order:

```bash
cd frontend
npm run typecheck
npx vitest run
npm run build
```

Report what was observed, including the test counts. Never infer success from "it should work". The
test count may grow; **it must never shrink**.

## Boundaries

- **Never import from `repos/`.** Application code imports from normal package dependencies only. See
  `docs/VENDORED.md`.
- **No new runtime dependency and no CSP change** unless the work item says so in as many words.
- **Stay inside the work item's file list.** If a correct implementation needs a file the item does
  not name, stop and say so rather than widening it.
- Where a plan governs the work, the plan outranks judgement and `CLAUDE.md` outranks the plan. A
  plan's stop condition means stopping and asking, not choosing the smaller violation.

## Naming

`Seam` is a **domain** term from `CONTEXT.md` — where two consecutive Ranges meet. The `tdd` skill
uses "seam" for the public interface a test observes. These are unrelated, and **only the domain
meaning is ever written into a name**. Name test boundaries after their module (`SessionController`,
`DeviceScreen`).

## What this container cannot verify

No microphone, no WebGPU, no real recording path, no network. Say so plainly and mark such work for
the owner's hand test rather than faking coverage.

## Committing

A commit on the current branch is expected once `typecheck`, `vitest` and `build` are all green — not
on green tests alone. **Pushing is the owner's act**, never an agent's.
