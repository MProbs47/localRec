---
name: implement-ticket
description: "Implement one ticket as orchestrator: tests first, Sonnet workers one at a time, the deterministic gates, three reviews, one commit. Used by the ticket loop (just loop) and by hand for a single ticket."
disable-model-invocation: true
---

# Implement a ticket

You are the orchestrator. Read `AGENTS.md` first, then `docs/architecture.md` (quality goals, constraints, building blocks), `GLOSSARY.md`, the ADRs that touch the area and the parent spec, which the ticket loop appends to the ticket. Then run `just map` and read only the files the ticket touches and their neighbours; the map matches calls by name and only says where to read first.

Started by hand with only a ticket reference: fetch the ticket and its comments as `docs/agents/issue-tracker.md` describes, state its title, and take the current `HEAD` as the fixed point.

## 1. Tests first

Write the failing tests for the acceptance criteria yourself, before any worker starts. Each test checks behaviour through the public interface, not how the code is built; fails for the right reason before the implementation exists (run it and see it fail); and needs no test-only branch in production code. It is fast unless the criterion is about the seam to a real service itself; then it is a slow test as `AGENTS.md` defines it.

## 2. Workers

Delegate implementation to Sonnet workers (Agent tool, model "sonnet") ONE AT A TIME, never in parallel: they share one working tree. Give each worker exactly one bounded task (one module, one rule, one test file), the files it may touch, the `just map` lines of those files and of the symbols it must call, and these orders: no agents, no commits, no edits outside its files; run `just fix` and the tests for its task before reporting.

After each worker, check its work before starting the next: `git diff --stat` shows only the allowed files, and the diff confirms its report. Otherwise revert its changes (`git checkout -- <files>`) and retry once; if it fails again, abort the ticket.

## 3. Gates

Run them yourself, never from a worker's report: `just fix`, then `just check`, which must end green. If the ticket added or changed a slow test, also run `just check-slow` and name its result in your final output: green, red, or not run (exit code 77).

**Shape exceptions.** Only you, never a worker, and only after `just check` went red on a shape limit (file length, comment share, document length) of one file: when splitting or trimming that file would make it worse, add an entry to `docs/shape-exceptions.toml` (its header shows the format) with the reason and this ticket's number, and raise the limit no further than the file needs. Commit it with a trailer `Shape-Exception: <path> - <reason>`, comment the same on the ticket (`docs/agents/issue-tracker.md`), then run the gates again.

## 4. Reviews

Three independent reviews of the change since the fixed point: Standards, Spec and Ponytail. The reviewers get the change and a fixed brief, nothing from you.

- **Started by the ticket loop:** start no review. Commit first (section 5); the loop runs the reviewers and resumes you with their reports.
- **Started by hand:** after your commit, start three fresh agents (Agent tool, model "opus"). Give each the text of one brief from this skill's folder (`review-standards.md`, `review-spec.md`, `review-ponytail.md`) followed by `review-rules.md`, the fixed point, the output of `just impact <fixed point>`, and for Spec the ticket. Add no account of your own work.

Decide on every finding. Fix every Standards and Spec finding and every Ponytail "Must fix" and "Should fix" through Sonnet workers; "Nice to have" is optional. Run the gates again and commit the fixes as a new commit; if you reject all findings, commit nothing. Your final output lists every finding with "fixed" or "rejected" and one sentence of reason; the ticket loop posts it to the issue, so rejections go there, not into a commit message. There is one review round per ticket.

## 5. Commit

Commit on the current branch as soon as the gates are green, with a message as `AGENTS.md` prescribes. Do not touch labels; the ticket loop sets them.

Acceptance criteria marked as an owner step or owner test are not yours; leave them open. If the ticket tells you to stop and ask the owner in a case that occurs, commit only the documented finding and say so in your final output.

Commit NOTHING, leave the tree clean (`git reset --hard <fixed point>` and `git clean -fd`) and name the reason in your final output when the ticket needs a gate change, departs from `docs/architecture.md` or an accepted ADR, or cannot be completed cleanly.
