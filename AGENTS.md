This is localRec, a free, open-source PWA that transcribes speech and identifies speakers entirely on-device, using Whisper Large v3 Turbo over WebGPU.

Read a library's source, not its README: `mediabunny` ships its TypeScript sources in `frontend/node_modules/mediabunny/src/`, and `repos/` is an optional, usually-empty local scratch area. See docs/VENDORED.md.

CONTEXT.md — the ubiquitous language (Recording, Run, Range, Seam, Gap, Speaker Timeline …) plus the decision codes the code comments cite. Relevant when orienting to the codebase or discussing domain concepts. The codebase is English-only; keep it that way.

## Agent skills

### Issue tracker

GitHub Issues on `MProbs47/localRec` (the `origin` remote). The repository is public, and `gh` must always be called with an explicit `--repo MProbs47/localRec`. Issues never contain transcripts, audio, file names or paths. See `docs/agents/issue-tracker.md`.

### Triage labels

The five canonical roles, each label string equal to its name (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`), so the mapping is an identity table. All five exist in the tracker (verified 2026-12-17), so `gh issue edit --add-label` works directly with `--repo MProbs47/localRec`; should a label ever go missing, recreate it once with `gh label create "<name>" --repo MProbs47/localRec`. `ready-for-agent` is narrowed by the Reality boundary and by "pushing is the owner's act". See `docs/agents/triage-labels.md`.

### Coding standards

`CODING_STANDARDS.md` at the root. Read it before writing code — it holds the rules that bind every session whichever skill is driving: English-only, never edit a test to make code pass, the `typecheck → vitest → build` gate, no imports from `repos/`, no new dependency or CSP change without an explicit say-so, and what this container cannot verify (no microphone, no WebGPU, no network). It is also what the Standards axis of `/code-review` reads.

### Build chain and TDD

The chain is `to-tickets → /implement → /code-review`, **one ticket per fresh session**, context cleared between tickets. Run the `/implement` session on Sonnet (`/model sonnet` before invoking it) and everything else on Opus — a skill cannot switch models, so if you are about to implement and you are not Sonnet, say so before starting. `/code-review` is ambiguous here: Claude Code ships its own bug-hunting one, so name Matt's two-axis review explicitly as `/mattpocock-skills:code-review`, and run it in a **fresh** session rather than the one that wrote the code. The `tdd` red → green loop applies to new behaviour and bug fixes; under a behaviour-equality contract the existing suite is the oracle and stays unchanged. Note the vocabulary collision: `Seam` in `CONTEXT.md` is the domain term (where two Ranges meet), while the `tdd` skill says "seam" for a test boundary — only the domain meaning is ever written into a name. See `docs/agents/tdd.md`.

### Domain docs

Single-context: `CONTEXT.md` at the root is the glossary and the decision record. Cited codes (`ADR-`, `SD-`, `KTD`, `R…`) come from planning documents that are not part of this repository, and `CONTEXT.md` explains the recurring ones. `docs/adr/` is an empty skeleton (`docs/adr/template.md`); ADRs will be written there later and the codes migrated then. See `docs/agents/domain.md`.