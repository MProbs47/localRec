# Issue tracker: GitHub

Issues and specs for this repo live as GitHub issues on **`MProbs47/recordz`** (the `origin`
remote). Use the `gh` CLI for all operations.

## Always pass `--repo`

```
origin   https://github.com/MProbs47/recordz.git    ← tracker of record, the only remote of a fresh clone
public   https://github.com/MProbs47/localRec.git   ← public mirror, a second remote in the owner's clone only
```

`gh` normally infers the repo from `git remote -v`. **That inference is unreliable here**: in the
owner's clone there are two remotes and neither is named `upstream`, and a container clone has a
different remote set again. Every command below therefore passes `--repo MProbs47/recordz`
explicitly. Do not rely on the default.

A one-time alternative the owner may set (not assumed by these skills):
`gh repo set-default MProbs47/recordz`.

### The public mirror is not the tracker

`MProbs47/localRec` is the published mirror users see. A user-facing bug report may well arrive
there. It is still not the tracker of record: triage, specs and agent work all happen on `recordz`.
When a report arrives on the mirror, restate it as an issue on `recordz` and link back — don't fork
the queue.

## Privacy rule for every issue body

This is a project whose core promise is that nothing leaves the device. An issue is the one place
where that promise can be broken by us rather than by the code. **Never paste into an issue:**

- transcript text or speaker names
- audio, or any part of a recording
- file names, folder names, or absolute paths
- a user's e-mail address or machine name

What belongs in a bug report instead: the problem **code**, the build stamp, browser + OS, and the
copyable report block (which is built to contain none of the above — see
`src/diagnostics/report.ts` and its privacy-invariant test). If a user pastes something from the
list above, redact it when restating the issue.

## Conventions

- **Create an issue**:
  `gh issue create --repo MProbs47/recordz --title "..." --body "..."`. Use a heredoc for
  multi-line bodies.
- **Read an issue**: `gh issue view <number> --repo MProbs47/recordz --comments`
- **List issues**:
  `gh issue list --repo MProbs47/recordz --state open --json number,title,body,labels,comments --jq '[.[] | {number, title, body, labels: [.labels[].name], comments: [.comments[].body]}]'`
  with appropriate `--label` and `--state` filters.
- **Comment**: `gh issue comment <number> --repo MProbs47/recordz --body "..."`
- **Apply / remove labels**: `gh issue edit <number> --repo MProbs47/recordz --add-label "..."` /
  `--remove-label "..."`
- **Close**: `gh issue close <number> --repo MProbs47/recordz --comment "..."`

## Pull requests as a triage surface

**PRs as a request surface: no.** _(Set to `yes` if this repo treats external PRs as feature
requests.)_

When set to `yes`, PRs run through the same labels and states as issues, using the `gh pr`
equivalents:

- **Read a PR**: `gh pr view <number> --repo MProbs47/recordz --comments` and
  `gh pr diff <number> --repo MProbs47/recordz` for the diff.
- **List external PRs for triage**:
  `gh pr list --repo MProbs47/recordz --state open --json number,title,body,labels,author,authorAssociation,comments`
  then keep only `authorAssociation` of `CONTRIBUTOR`, `FIRST_TIME_CONTRIBUTOR`, or `NONE` (drop
  `OWNER`/`MEMBER`/`COLLABORATOR`).
- **Comment / label / close**: `gh pr comment`, `gh pr edit --add-label`/`--remove-label`,
  `gh pr close` — each with `--repo`.

GitHub shares one number space across issues and PRs, so a bare `#42` may be either — resolve with
`gh pr view 42` and fall back to `gh issue view 42`.

## When a skill says "publish to the issue tracker"

Create a GitHub issue on `MProbs47/recordz`.

## When a skill says "fetch the relevant ticket"

Run `gh issue view <number> --repo MProbs47/recordz --comments`.

## Local planning documents are not issues

This repo already has a working convention that predates the tracker: substantial work is planned in
`docs/plans/*.md`, versioned in the private `recordz` repo since 2026-08-14 and **never mirrored to
the public `localRec`** (see `.gitignore`). Issues do not replace those plans and must not be
treated as their mirror. A rough division that matches how the repo actually works:

- **Issue** — an incoming report, a bounded bug, a discrete task someone could pick up.
- **Plan in `docs/plans/`** — a multi-unit refactor with a verification contract and acceptance
  gates.

An issue may point at a plan by name; it must not paste the plan's content, because plans stay out
of the public mirror by intent.

## Where `code-review` should look for a spec

`/code-review` step 2 hunts for the originating spec in this order: issue references in commit
messages → a path passed as an argument → a spec file under `docs/`, `specs/` or `.scratch/`.

Two repo facts change how that lands:

- **Commit messages here carry no issue numbers.** The convention is a value-communicating English
  subject line, not `Closes #45`. So step 1 will usually find nothing — that is expected, not a
  defect. It starts to work the moment issues exist and commits reference them.
- **There is no `.scratch/` and no `specs/`.** Substantial work is specified in **`docs/plans/*.md`**
  — present in any clone of `recordz`, absent from the public mirror. Where the plans are missing,
  the Spec axis should report "no spec available" rather than reaching for the README.

## Wayfinding operations

_Status: `wayfinder` ships with the plugin and is invocable. Nothing in this repo uses it yet, so
the conventions below are settled in advance rather than in force._

The **map** is a single issue with **child** issues as tickets.

- **Map**: a single issue labelled `wayfinder:map`, holding the Notes / Decisions-so-far / Fog body.
  `gh issue create --repo MProbs47/recordz --label wayfinder:map`.
- **Child ticket**: an issue linked to the map as a GitHub sub-issue (`gh api` on the sub-issues
  endpoint). Where sub-issues aren't enabled, add the child to a task list in the map body and put
  `Part of #<map>` at the top of the child body. Labels: `wayfinder:<type>`
  (`research`/`prototype`/`grilling`/`task`). Once claimed, the ticket is assigned to the driving
  dev.
- **Blocking**: GitHub's **native issue dependencies**. Add an edge with
  `gh api --method POST repos/MProbs47/recordz/issues/<child>/dependencies/blocked_by -F issue_id=<blocker-db-id>`,
  where `<blocker-db-id>` is the blocker's numeric **database id**
  (`gh api repos/MProbs47/recordz/issues/<n> --jq .id`, _not_ the `#number` or `node_id`). GitHub
  reports `issue_dependencies_summary.blocked_by` (open blockers only — the live gate). Where
  dependencies aren't available, fall back to a `Blocked by: #<n>, #<n>` line at the top of the child
  body. A ticket is unblocked when every blocker is closed.
- **Frontier query**: list the map's open children, drop any with an open blocker
  (`issue_dependencies_summary.blocked_by > 0`) or an assignee; first in map order wins.
- **Claim**: `gh issue edit <n> --repo MProbs47/recordz --add-assignee @me` — the session's first
  write.
- **Resolve**: `gh issue comment`, then `gh issue close`, then append a context pointer to the map's
  Decisions-so-far.
