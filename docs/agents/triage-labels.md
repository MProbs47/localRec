# Triage Labels

The skills speak in terms of five canonical triage roles. This file maps those roles to the actual
label strings used in this repo's issue tracker (`MProbs47/recordz` — see `issue-tracker.md`).

**Defaults kept as-is:** the tracker has no pre-existing label vocabulary to align with, so each
label string equals its role name. Nothing to translate.

| Label in mattpocock/skills | Label in our tracker | Meaning                                  |
| -------------------------- | -------------------- | ---------------------------------------- |
| `needs-triage`             | `needs-triage`       | Maintainer needs to evaluate this issue  |
| `needs-info`               | `needs-info`         | Waiting on reporter for more information |
| `ready-for-agent`          | `ready-for-agent`    | Fully specified, ready for an AFK agent  |
| `ready-for-human`          | `ready-for-human`    | Requires human implementation            |
| `wontfix`                  | `wontfix`            | Will not be actioned                     |

When a skill mentions a role (e.g. "apply the AFK-ready triage label"), use the corresponding label
string from this table.

Edit the right-hand column to match whatever vocabulary you actually use.

## The labels exist in the tracker

All five labels were created and verified against the tracker on 2026-08-11 (see `CLAUDE.md`).
`gh issue edit --add-label` works directly; no bootstrap step is needed. Should a label ever go
missing, recreate it once with `gh label create "<name>" --repo MProbs47/recordz`.

## What `ready-for-agent` means in this repo

`/triage` reads this as "fully specified, an AFK agent could pick it up". Two of this repo's
standing constraints narrow that considerably, and a triage run that ignores them will label work
as agent-ready that no agent can finish:

- **The Reality boundary** (`CONTEXT.md`). Node/Vitest has no WebGPU, no OPFS, no `AudioContext`, no
  File System Access API and no Wake Lock. Anything whose acceptance depends on a real microphone,
  a real GPU or a real folder picker cannot be *verified* by an agent, only written by one. Such an
  issue is `ready-for-agent` **only if** it also names what the owner must check by hand on the
  device — otherwise it is `ready-for-human`.
- **Pushing is the owner's act** (`CODING_STANDARDS.md`). `/implement` commits to the current branch
  once `typecheck`, `vitest` and `build` are green — but nothing leaves the machine on its own: the
  owner pushes, and mirrors to the public `localRec` by hand. "Ready for agent" therefore never implies "ready to
  merge".

## `.out-of-scope/` does not exist here

`/triage` step 1(b) reads `.out-of-scope/*.md` to surface prior rejections. That directory is not
used in this repo. The equivalent prior art lives in two places, neither of which is a drop-in
substitute — read them rather than reporting the directory as missing:

- **`docs/review-flaggen.md`** — carries an explicit *anti-flags* section: findings that were
  examined and deliberately **not** actioned (resampler duplication in the worklet, the
  `DEFAULT_BASE_NAME` duplicate, the unbounded `maximumFileSizeToCacheInBytes`, the threefold CSP).
  A request that matches one of these has already been rejected.
- **`CONTEXT.md`** — the `_Avoid_` lines and the `SD-`/`KTD` principles record decisions that a
  request may be re-litigating (e.g. `KTD4` explains why `require-corp` stays rejected).

`review-flaggen.md` is versioned in the private `recordz` repo but not in the public mirror. Where
it is missing, that check simply cannot run; say so rather than reporting "no prior rejections
found".
