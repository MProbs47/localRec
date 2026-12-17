---
name: plan
description: "Write or update the project's technical layout (docs/architecture.md, lean arc42) and an ADR per real decision: quality goals, constraints, context, solution strategy, building blocks, deployment, cross-cutting concepts, risks. Run after grill-with-docs and before to-spec on a new project, later only when the architecture changes."
disable-model-invocation: true
---

# Plan the architecture

Produce `docs/architecture.md`: the lean arc42 layout that specs, tickets, the orchestrator and the three reviewers of the ticket loop build on.

## 1. Read

`AGENTS.md`, `GLOSSARY.md`, `docs/architecture.md`, every ADR in `docs/adr/`, the specs in `docs/specs/`, the conversation so far (usually a grill-with-docs session) and the code that exists. Use the vocabulary of the `codebase-design` skill for building blocks and seams.

## 2. Decide, one question at a time

Go through the arc42 sections of `docs/architecture.md` in order. For each, take what the conversation and the documents already settle. Ask the owner only where a choice has real alternatives and is costly to reverse. Per question:

- your recommendation first, with one sentence of reason;
- one or two alternatives, each with its trade-off in one sentence;
- one question per message, then wait for the answer.

Always settle these, because the reviewers judge against them:

- **Quality goals** (section 1): at most three, ranked, each with how it shows (for example "Usability: an offer is entered in under five minutes"). They tell the reviewers what to weigh, so "fast" or "secure" without a measure does not count.
- **Constraints** (section 2) and the expected load: the reviewers assume what is written here and nothing more.
- **Stack**, when `.copier-answers.yml` says `stack: offen` (not decided yet): `python`, `frontend` or `beides`, and with Python the backend, `none` or `fastapi`. With `fastapi` also the database, `none`, `sqlite` (one VM, modest writes, backed up by Litestream) or `postgres` (concurrent writers, larger data), and the deployment, `none` or `single-vm` (the app's own Linux VM with Docker, see `docs/operations.md` once added). The template brings only these, each with its checks, CI and sandbox.

Lean towards what the template already provides (Python with uv, TypeScript with Biome and Vitest) and towards boring, well-known technology. Decide only what the first spec needs; everything else goes under section 11 with the point by which it must be decided. Never ask what the code can answer.

## 3. Write

- `docs/architecture.md`: keep the twelve arc42 headings and their numbers. A section that needs nothing says "Not needed" with one sentence of reason; do not fill sections for the sake of it. At most 150 lines (`just check` enforces it). Section 3 gets one Mermaid context diagram (C4 level 1); more diagrams only where text cannot show it. No code, no file paths below the top-level module folders. Domain terms come from `GLOSSARY.md`; add a missing domain term there first.
- The header of `docs/architecture.md`: **Date** today and **Status** `accepted` once the owner agrees. The ticket loop refuses to start while the date still reads `YYYY-MM-DD`.
- `docs/architecture.toml`: every building block of section 5 with the folders or files that belong to it under `[blocks]`, and under `[allowed]` the blocks each may import. Everything not listed is forbidden, so list only what the solution strategy wants; `just check` enforces it from then on (`scripts/check-architecture.py`). Run `python3 scripts/check-architecture.py` after writing it: when existing code breaks a rule, show the owner the lines and let them choose between allowing the import and a ticket that removes it. Every declared path must exist, or the check fails: create a block's folder (with an empty `__init__.py` or a `.gitkeep`) when the code for it is still to be written. Leave the tables empty while the solution strategy names no building blocks yet.
- `docs/layout.toml`, once the stack is decided: the parts of the repo, one `[[part]]` table each with `name`, `lang`, `root`, `src`, optionally `tests` and `install` (the rules are in `scripts/layout.py`). Copier writes the default parts of the stack once; afterwards the file belongs to the project and changes only here. Change it when the solution strategy puts code elsewhere (another root, a second part) or the stack widens (`python` → `beides`: `copier update` leaves the file alone, and every check names the `[[part]]` lines to add). A part in a language the stack leaves out (a `typescript` part with `stack=python`) needs no `copier update` for its checks: every project has the recipes and CI jobs of both languages, and the ticket loop starts once a part is declared, also with `stack: offen`. The sandbox's toolchain still follows `stack` (Python, editor extensions, firewall packages): until the owner widens it with `copier update` and rebuilds the container, every recipe of that language names the update in one line. Run `python3 scripts/layout.py --roots` after writing it: a declared part without its root, its `pyproject.toml` or `package.json`, or a file in each source folder makes the checks fail.
- One ADR per decision with real alternatives, from `docs/adr/template.md`, numbered after the highest existing one, status "accepted" once the owner has agreed, and listed in section 9. "Enforced by" names a check where one is possible (a test, a lint rule, a CI job); `architecture.md` links the ADR instead of repeating its reasoning.
- An accepted ADR is never edited. A changed decision gets a new ADR that replaces the old one.
- New network domains the stack needs (package registries, APIs): list them for `.devcontainer/domains/project.txt` and let the owner confirm before you add them; the container needs a rebuild afterwards.

- The stack, when it was still `offen`: one ADR "Stack" with the decision, its reasons and the rejected stacks. Its "Enforced by" is the template's checks for the stack; it names the exact command the owner runs, e.g. `uvx --from copier==9.19.1 copier update --trust --defaults --data stack=python --data backend=fastapi --data database=postgres --data deploy=single-vm` (`database` and `deploy` only with `fastapi`), followed by "rebuild the container".

## 4. Close

Show the owner a short summary: the quality goals, the decisions taken, the ADRs written, the open risks. After the owner agrees, commit on the current branch, for example `Add architecture overview`.

Tell the owner to push this commit from the host before starting the ticket loop: the loop cuts its work branch from the remote `main` and refuses to start while the architecture exists only locally.

When the ADR "Stack" was written, give the owner its command and these steps, on the host, after the push: run the command in the clean project, commit and push the result, rebuild the container (`Dev Containers: Rebuild Container`), check that `just check` is green; with `deploy=single-vm`, set up the VM with the new `docs/operations.md`. Only the owner runs it, never you or the ticket loop: it changes the gates, the CI and the sandbox. Do it before the first ticket; later, code written without the stack's checks has to be brought up to them.

Next step for the owner: `/sandbox:to-spec` for the first piece of work, then `/sandbox:to-tickets`.
