# Domain Docs

How the engineering skills should consume this repo's domain documentation when exploring the
codebase. **Layout: single-context.**

## Before exploring, read these

- **`CONTEXT.md`** at the repo root — present, and the primary source. It is the ubiquitous language
  (Recording, Run, Range, Seam, Gap, Speaker Timeline, Annotation, Export …) plus the decision codes
  the code comments cite.
- **`docs/adr/`** — `template.md` and the first ADR, `0002-diagnostics-journal.md`. Older cited
  codes are not there yet; see "ADRs" below before concluding anything from that.

There is no `CONTEXT-MAP.md` and no per-context `CONTEXT.md`; this is a single-package repo
(`frontend/package.json`, no workspaces).

## ADRs: the first exists, older cited codes do not

**Read this before searching for `docs/adr/`.** `ADR-0001` ("App projiziert Zustand") is still cited in
`frontend/src/` — `session/recordingCoordinator.ts` and `App.test.tsx`. `docs/adr/` holds
`template.md` and ADR-0002 (the Diagnostics Journal); 0001 is skipped on purpose, because that code is
cited in the code with the other meaning above. Older cited codes are still explained in `CONTEXT.md`,
and ADRs for them will be written later and the codes migrated then. Until that
happens the absence of ADR content is **not** an oversight to be silently worked around:

- The cited decisions come from planning documents that are not part of this repository.
  `CONTEXT.md` states this explicitly in its "Principles" section: the short codes (`SD-`, `KTD`,
  `R…`, and by extension `ADR-`) come from those documents.
- `CONTEXT.md` resolves the handful of codes that **recur across the codebase** (`SD-2`, `SD-3`,
  `KTD4`, `KTD5`, `KTD7`, `KTD12`, `R14`, `R17`, `R19`) precisely so an outside reader can follow the
  comments without those documents. One-off codes are spelled out at their single comment site.
- Codes are **numbered per planning document, not globally**. The same code (`KTD4`) can mean
  entirely different things depending on which plan a comment traces back to. Never resolve a code by
  matching the string alone — check that the surrounding comment is discussing the same topic.

**What this means for a skill:**

- Do **not** report "no ADRs found" as a finding.
- Do **not** invent the content of a cited code. If a comment cites `ADR-0001` and you need to know
  what it says, either infer it from the citing comments (they are unusually explicit here) or ask.
- Do **not** write ADR content or migrate cited codes unprompted; that is the owner's call.

## What is versioned under `docs/`

Everything under `docs/` is versioned except `docs/debug/screenshots/` (a captured frame can hold
transcript text or user paths) and the personal `docs/repo-erklaert.html`. The planning documents
(`docs/plans/`, `docs/ui/`, `docs/test/`) and loose reports are not part of this repository; they
live in the private `MProbs47/recordz` repository. Do not copy their content into anything
published (issues, README, commit messages).

## Use the glossary's vocabulary

When your output names a domain concept — an issue title, a refactor proposal, a hypothesis, a test
name, a variable — use the term as defined in `CONTEXT.md`, and respect its `_Avoid_` lines. They are
not stylistic preferences; several of them separate concepts that are genuinely distinct and were
confused before:

- **Recording Session** (the live act) vs. **Recording** (the audio material) vs. **Local Recording**
  (a Capture Mode) — three different things, all of which "recording" would collapse.
- **Run** (one processing of one Recording) vs. **pass** (reserved for the second, speaker-only pass
  *within* a Run).
- **Range** (the decode unit) vs. **chunk**/**block** — both already taken on the live path.
- **Gap** (a recorded outcome that travels into the transcript) vs. **error**/**failure** — a Gap is
  explicitly not an abort.
- **Annotation** (the run the user triggers) vs. **diarization** (the underlying technique).

If the concept you need isn't in the glossary, that's a signal — either you're inventing language the
project doesn't use (reconsider), or there's a real gap (note it for `/domain-modeling`).

## Language rule

**The codebase is English-only** (`AGENTS.md`): code, comments, identifiers, `CONTEXT.md`, `README.md`
and these agent docs. German appears only where it points at the screen — user-facing UI strings live
in `frontend/src/i18n/strings.de.ts`; issues are the one other place (see `CODING_STANDARDS.md`). Do not "fix" either direction.

## Flag ADR conflicts

If your output contradicts a decision recorded in `CONTEXT.md` (a `SD-`/`KTD`/`R…` principle) or a
code cited in a comment, surface it explicitly rather than silently overriding:

> _Contradicts SD-3 (graceful degradation) — but worth reopening because…_

Two principles are load-bearing and worth naming before you propose anything that touches them:

- **SD-3** — an optional feature failing must never take the app down with it. Any diarization
  failure resolves to the plain transcript, never to an app-level error.
- **Offline Promise** — enforced, not asserted: the build scans the produced artifact for any
  dependency carrying a network interface (`frontend/src/trust/dependencyIntegrity.ts`), and every model must
  load through the caching layer. A proposal that adds a runtime dependency or a direct model URL
  breaks it without anything failing at runtime.
