#!/usr/bin/env python3
"""Fails when a commit message breaks the project's rules.

usage: check-commit-msg.py <file with the message>   (- reads stdin)

Subject: starts with a capital letter, imperative, at most 60 characters,
no full stop at the end. With COMMIT_MSG_ISSUE=<n> in the environment (the
ticket loop sets it) the subject ends in "(#<n>)".
Body: optional, after one blank line, at most 5 lines of at most 72
characters. It gives the reason where the diff does not show it.
Never: AI attribution, emoji, "This commit ..." or "I ..." openers, praise.
With COMMIT_MSG_ISSUE set, no Co-Authored-By line at all and no exemption.
Without it, the messages git writes itself (Merge branch ..., Revert "...")
are exempt.
A change to docs/shape-exceptions.toml needs a trailer "Shape-Exception:
<path> - <reason>" (or with an en dash), which the body limits ignore. The
change is the staged one, or the commit COMMIT_MSG_COMMIT=<sha> names.

The ticket loop installs this as the commit-msg hook of its Claude runs and
checks every commit of a ticket again before it pushes.
"""

import os
import re
import subprocess
import sys

SUBJECT_MAX = 60
BODY_MAX_LINES = 5
BODY_MAX_WIDTH = 72
EXEMPT = re.compile(r"^(Merge (branch|remote-tracking branch|pull request|tag) |Revert \")")
ATTRIBUTION = re.compile(r"co-authored-by:.*(claude|anthropic)|generated with", re.IGNORECASE)
CO_AUTHOR = re.compile(r"^co-authored-by:", re.IGNORECASE | re.MULTILINE)
OPENER = re.compile(r"^(this (commit|change|patch)|i|we)\b", re.IGNORECASE)
PRAISE = re.compile(
    r"\b(comprehensive|seamless|elegant|production-ready|best practices?)\b",
    re.IGNORECASE,
)
EMOJI = re.compile("[☀-➿\U0001f000-\U0001faff]")
SHAPE_EXCEPTIONS = "docs/shape-exceptions.toml"
SHAPE_TRAILER = re.compile(r"^Shape-Exception:\s*\S+\s+[\u2013-]\s+\S", re.IGNORECASE)


def subject_problems(subject: str, issue: str) -> list[str]:
    problems = []
    if not subject.strip():
        return ["the subject (first line) is empty"]
    if len(subject) > SUBJECT_MAX:
        problems.append(f"subject has {len(subject)} characters, at most {SUBJECT_MAX}")
    if not subject[0].isupper():
        problems.append("subject must start with a capital letter (imperative: Add, Fix, Remove)")
    if subject.rstrip().endswith("."):
        problems.append("subject must not end with a full stop")
    if issue and not subject.endswith(f"(#{issue})"):
        problems.append(f"subject must end with (#{issue})")
    return problems


def body_problems(lines: list[str]) -> list[str]:
    problems = []
    if lines and lines[0].strip():
        problems.append("the second line must be blank")
    body = [line for line in lines[1:] if line.strip() and not SHAPE_TRAILER.match(line)]
    if len(body) > BODY_MAX_LINES:
        problems.append(
            f"body has {len(body)} lines, at most {BODY_MAX_LINES}: "
            "give the reason, not what the diff or the ticket already says"
        )
    wide = [line for line in body if len(line) > BODY_MAX_WIDTH]
    if wide:
        problems.append(f"{len(wide)} body line(s) are wider than {BODY_MAX_WIDTH} characters")
    return problems


def wording_problems(text: str, subject: str, issue: str) -> list[str]:
    problems = []
    if ATTRIBUTION.search(text) or (issue and CO_AUTHOR.search(text)):
        problems.append("no AI attribution (Co-Authored-By: Claude, Generated with ...)")
    if EMOJI.search(text):
        problems.append("no emoji")
    if OPENER.match(subject):
        problems.append('no "This commit ...", "I ..." or "We ..." opener: start with the verb')
    praise = PRAISE.search(text)
    if praise:
        problems.append(f'no praise words ("{praise.group(0)}"): say what changed')
    return problems


def changed_files() -> list[str]:
    """The files of the commit under check; none outside a repo."""
    sha = os.environ.get("COMMIT_MSG_COMMIT", "")
    command = ["git", "diff", "--cached", "--name-only"]
    if sha:
        command = ["git", "diff-tree", "--no-commit-id", "--name-only", "-r", "--root", sha]
    result = subprocess.run(command, capture_output=True, text=True, check=False)  # noqa: S603
    return result.stdout.splitlines() if result.returncode == 0 else []


def trailer_problems(lines: list[str]) -> list[str]:
    if SHAPE_EXCEPTIONS not in changed_files():
        return []
    if any(SHAPE_TRAILER.match(line) for line in lines):
        return []
    return [
        f"{SHAPE_EXCEPTIONS} changed: add a trailer "
        '"Shape-Exception: <path> - <reason>" for the exception'
    ]


def problems_of(text: str, issue: str) -> list[str]:
    lines = [line.rstrip() for line in text.splitlines() if not line.startswith("#")]
    while lines and not lines[-1]:
        lines.pop()
    subject = lines[0] if lines else ""
    if not issue and EXEMPT.match(subject):
        return []
    return (
        subject_problems(subject, issue)
        + body_problems(lines[1:])
        + wording_problems("\n".join(lines), subject, issue)
        + trailer_problems(lines)
    )


def main(argv: list[str]) -> int:
    if len(argv) != 1:
        sys.stderr.write("usage: check-commit-msg.py <file with the message>\n")
        return 2
    if argv[0] == "-":
        text = sys.stdin.read()
    else:
        with open(argv[0], encoding="utf-8") as handle:
            text = handle.read()
    problems = problems_of(text, os.environ.get("COMMIT_MSG_ISSUE", ""))
    if problems:
        first_line = text.splitlines()[0] if text.strip() else ""
        sys.stderr.write(f'Commit message rejected ("{first_line[:70]}"):\n')
        for problem in problems:
            sys.stderr.write(f"  - {problem}\n")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
