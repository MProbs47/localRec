# Issue tracker: GitHub

Issues and specs for this repo live as GitHub issues on **`MProbs47/localRec`** (the `origin`
remote). The repository is public. Use the `gh` CLI for all operations.

## Always pass `--repo`

```
origin   https://github.com/MProbs47/localRec   ← the only remote, and the tracker
```

`gh` normally infers the repo from `git remote -v`, but a container clone can have a different
remote set. Every command below therefore passes `--repo MProbs47/localRec` explicitly. Do not rely
on the default.

A one-time alternative the owner may set (not assumed by these skills):
`gh repo set-default MProbs47/localRec`.

The private repository `MProbs47/recordz` is archived. It holds the old planning documents
and the old issues; none of that is part of this repository.

## Privacy rule for every issue body

This is a project whose core promise is that nothing leaves the device. An issue on this public
tracker is the one place where that promise can be broken by us rather than by the code. **Never paste into an issue:**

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
  `gh issue create --repo MProbs47/localRec --title "..." --body "..."`. Use a heredoc for
  multi-line bodies.
- **Read an issue**: `gh issue view <number> --repo MProbs47/localRec --comments`
- **List issues**:
  `gh issue list --repo MProbs47/localRec --state open --json number,title,body,labels,comments --jq '[.[] | {number, title, body, labels: [.labels[].name], comments: [.comments[].body]}]'`
  with appropriate `--label` and `--state` filters.
- **Comment**: `gh issue comment <number> --repo MProbs47/localRec --body "..."`
- **Apply / remove labels**: `gh issue edit <number> --repo MProbs47/localRec --add-label "..."` /
  `--remove-label "..."`
- **Close**: `gh issue close <number> --repo MProbs47/localRec --comment "..."`

## Pull requests as a triage surface

**PRs as a request surface: no.** _(Set to `yes` if this repo treats external PRs as feature
requests.)_

When set to `yes`, PRs run through the same labels and states as issues, using the `gh pr`
equivalents:

- **Read a PR**: `gh pr view <number> --repo MProbs47/localRec --comments` and
  `gh pr diff <number> --repo MProbs47/localRec` for the diff.
- **List external PRs for triage**:
  `gh pr list --repo MProbs47/localRec --state open --json number,title,body,labels,author,authorAssociation,comments`
  then keep only `authorAssociation` of `CONTRIBUTOR`, `FIRST_TIME_CONTRIBUTOR`, or `NONE` (drop
  `OWNER`/`MEMBER`/`COLLABORATOR`).
- **Comment / label / close**: `gh pr comment`, `gh pr edit --add-label`/`--remove-label`,
  `gh pr close` — each with `--repo`.

GitHub shares one number space across issues and PRs, so a bare `#42` may be either — resolve with
`gh pr view 42` and fall back to `gh issue view 42`.

## When a skill says "publish to the issue tracker"

Create a GitHub issue on `MProbs47/localRec`.

## When a skill says "fetch the relevant ticket"

Run `gh issue view <number> --repo MProbs47/localRec --comments`.

## Where `code-review` should look for a spec

`/code-review` step 2 hunts for the originating spec in this order: issue references in commit
messages → a path passed as an argument → a spec file under `docs/`, `specs/` or `.scratch/`.

Two repo facts change how that lands:

- **Commit messages here carry no issue numbers.** The convention is a value-communicating English
  subject line, not `Closes #45`. So step 1 will usually find nothing — that is expected, not a
  defect. It starts to work the moment issues exist and commits reference them.
- **There is no `.scratch/` and no root-level `specs/`.** The spec location is `docs/specs/`, which
  holds only `template.md` so far. Where no spec exists, the Spec axis should report "no spec
  available" rather than reaching for the README.

## Wayfinding operations

_Status: `wayfinder` ships with the plugin and is invocable. Nothing in this repo uses it yet, so
the conventions below are settled in advance rather than in force._

The **map** is a single issue with **child** issues as tickets.

- **Map**: a single issue labelled `wayfinder:map`, holding the Notes / Decisions-so-far / Fog body.
  `gh issue create --repo MProbs47/localRec --label wayfinder:map`.
- **Child ticket**: an issue linked to the map as a GitHub sub-issue (`gh api` on the sub-issues
  endpoint). Where sub-issues aren't enabled, add the child to a task list in the map body and put
  `Part of #<map>` at the top of the child body. Labels: `wayfinder:<type>`
  (`research`/`prototype`/`grilling`/`task`). Once claimed, the ticket is assigned to the driving
  dev.
- **Blocking**: GitHub's **native issue dependencies**. Add an edge with
  `gh api --method POST repos/MProbs47/localRec/issues/<child>/dependencies/blocked_by -F issue_id=<blocker-db-id>`,
  where `<blocker-db-id>` is the blocker's numeric **database id**
  (`gh api repos/MProbs47/localRec/issues/<n> --jq .id`, _not_ the `#number` or `node_id`). GitHub
  reports `issue_dependencies_summary.blocked_by` (open blockers only — the live gate). Where
  dependencies aren't available, fall back to a `Blocked by: #<n>, #<n>` line at the top of the child
  body. A ticket is unblocked when every blocker is closed.
- **Frontier query**: list the map's open children, drop any with an open blocker
  (`issue_dependencies_summary.blocked_by > 0`) or an assignee; first in map order wins.
- **Claim**: `gh issue edit <n> --repo MProbs47/localRec --add-assignee @me` — the session's first
  write.
- **Resolve**: `gh issue comment`, then `gh issue close`, then append a context pointer to the map's
  Decisions-so-far.
