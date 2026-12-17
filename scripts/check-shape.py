#!/usr/bin/env python3
"""Fails on files that are too long or carry too much commentary.

usage: check-shape.py [--max-file-lines N] [<dir> ...]

Two limits, per source file (Python, TypeScript and JavaScript, shell):
- at most MAX_FILE_LINES lines (--max-file-lines);
- comments and docstrings at most MAX_COMMENT_RATIO of the code lines, for
  files with at least MIN_CODE_LINES code lines.
Plus a line limit per document in DOC_LIMITS, so the architecture overview
stays a page and does not grow into a pile of prose.

One file may go past a limit only through an entry in
docs/shape-exceptions.toml (paths relative to the working directory, which
is the repo root); the entries are printed on every run:

    [[exception]]
    path = "src/shop/tariffs.py"
    max_lines = 480            # and/or max_comment_share = 0.3
    reason = "One tariff table; split, it would no longer read as one"
    ticket = 42

An entry without a reason or a ticket is an error, and so is one that is no
longer needed: a raised limit the file keeps without it, or a missing file.

A comment states a constraint the code cannot show. Narration of what the
next line does is noise; this check keeps it from piling up. Tool
directives (noqa, type: ignore, biome-ignore, ...) do not count.
"""

import argparse
import ast
import io
import re
import sys
import tokenize
import tomllib
from dataclasses import dataclass
from pathlib import Path

MAX_FILE_LINES = 400
MAX_COMMENT_RATIO = 0.20
MIN_CODE_LINES = 25
DOC_LIMITS = {"docs/architecture.md": 150}
EXCEPTIONS = "docs/shape-exceptions.toml"
ENTRY_KEYS = {"path", "max_lines", "max_comment_share", "reason", "ticket"}

PYTHON_SUFFIXES = {".py"}
SCRIPT_SUFFIXES = {".ts", ".tsx", ".mts", ".js", ".jsx", ".mjs"}
SHELL_SUFFIXES = {".sh", ".bash"}
SKIP_DIRS = {"node_modules", ".venv", "dist", ".next", "__pycache__"}

PYTHON_DIRECTIVE = re.compile(r"#\s*(type:|noqa|pragma|ruff:|mypy:|!)")
SCRIPT_DIRECTIVE = re.compile(r"//\s*(biome-ignore|@ts-|/\s*<reference)")
SHELL_DIRECTIVE = re.compile(r"#(!|\s*shellcheck\s)")
HEREDOC = re.compile(r"<<-?\s*['\"]?(\w+)['\"]?")
NOISE_TOKENS = {
    tokenize.COMMENT,
    tokenize.NL,
    tokenize.NEWLINE,
    tokenize.INDENT,
    tokenize.DEDENT,
    tokenize.ENDMARKER,
}
DOCSTRING_OWNERS = (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)


def docstring_lines(source: str) -> set[int]:
    lines: set[int] = set()
    for node in ast.walk(ast.parse(source)):
        if not isinstance(node, DOCSTRING_OWNERS) or not node.body:
            continue
        first = node.body[0]
        is_docstring = (
            isinstance(first, ast.Expr)
            and isinstance(first.value, ast.Constant)
            and isinstance(first.value.value, str)
        )
        if is_docstring:
            lines.update(range(first.lineno, (first.end_lineno or first.lineno) + 1))
    return lines


def count_python(source: str) -> tuple[int, int]:
    """Returns (code lines, comment and docstring lines)."""
    docs = docstring_lines(source)
    comments = 0
    code: set[int] = set()
    for token in tokenize.generate_tokens(io.StringIO(source).readline):
        if token.type == tokenize.COMMENT:
            if not PYTHON_DIRECTIVE.match(token.string):
                comments += 1
        elif token.type not in NOISE_TOKENS:
            code.update(range(token.start[0], token.end[0] + 1))
    return len(code - docs), comments + len(docs)


def count_script(source: str) -> tuple[int, int]:
    """Returns (code lines, comment lines); comments are counted by line start."""
    code = 0
    comments = 0
    in_block = False
    for raw in source.splitlines():
        line = raw.strip()
        if not line:
            continue
        if in_block or line.startswith("/*"):
            comments += 1
            in_block = "*/" not in line
        elif line.startswith("//"):
            if not SCRIPT_DIRECTIVE.match(line):
                comments += 1
        else:
            code += 1
    return code, comments


def count_shell(source: str) -> tuple[int, int]:
    """Returns (code lines, comment lines); heredoc lines are text, so code."""
    code = 0
    comments = 0
    until = ""
    for raw in source.splitlines():
        line = raw.strip()
        if until:
            code += 1
            until = "" if line == until else until
        elif not line:
            continue
        elif line.startswith("#"):
            comments += 0 if SHELL_DIRECTIVE.match(line) else 1
        else:
            code += 1
            heredoc = HEREDOC.search(line)
            until = heredoc.group(1) if heredoc else ""
    return code, comments


COUNTERS = {
    **dict.fromkeys(PYTHON_SUFFIXES, count_python),
    **dict.fromkeys(SHELL_SUFFIXES, count_shell),
}
SOURCE_SUFFIXES = PYTHON_SUFFIXES | SCRIPT_SUFFIXES | SHELL_SUFFIXES


@dataclass(frozen=True)
class Limits:
    lines: int
    comment_share: float | None  # None: a document, no comment limit


@dataclass(frozen=True)
class Entry:
    path: str
    normal: Limits
    limits: Limits
    raised: dict[str, float]
    reason: str
    ticket: int


def measure(path: Path) -> tuple[int, int, int]:
    """Returns (lines, code lines, comment lines); documents have no code."""
    source = path.read_text(encoding="utf-8")
    total = len(source.splitlines())
    if path.suffix not in SOURCE_SUFFIXES:
        return total, 0, 0
    code, comments = COUNTERS.get(path.suffix, count_script)(source)
    return total, code, comments


def too_long(lines: int, limits: Limits) -> bool:
    return lines > limits.lines


def too_chatty(code: int, comments: int, limits: Limits) -> bool:
    share = limits.comment_share
    return share is not None and code >= MIN_CODE_LINES and comments > code * share


def problems(name: str, path: Path, limits: Limits) -> list[str]:
    lines, code, comments = measure(path)
    found = []
    if too_long(lines, limits):
        advice = (
            "split the file" if limits.comment_share is not None else "move reasoning into ADRs"
        )
        found.append(f"{name}: {lines} lines, limit is {limits.lines}; {advice}")
    if too_chatty(code, comments, limits):
        found.append(
            f"{name}: {comments} comment lines for {code} code lines, limit is "
            f"{limits.comment_share:.0%}; keep only comments that state a constraint"
        )
    return found


def normal_limits(name: str, max_lines: int) -> Limits | None:
    if name in DOC_LIMITS:
        return Limits(DOC_LIMITS[name], None)
    if Path(name).suffix in SOURCE_SUFFIXES:
        return Limits(max_lines, MAX_COMMENT_RATIO)
    return None


def is_number(value: object) -> bool:
    return isinstance(value, int | float) and not isinstance(value, bool)


def entry_error(raw: dict[str, object], normal: Limits | None) -> str:
    """What is wrong with an exception entry; empty when nothing is."""
    reason, ticket = raw.get("reason"), raw.get("ticket")
    lines, share = raw.get("max_lines", 1), raw.get("max_comment_share", 0.0)
    checks = [
        (bool(set(raw) - ENTRY_KEYS), f"unknown key(s) {', '.join(sorted(set(raw) - ENTRY_KEYS))}"),
        (not isinstance(reason, str) or not reason.strip(), "reason is missing"),
        (
            not isinstance(ticket, int) or isinstance(ticket, bool) or ticket < 1,
            "ticket is missing (the issue number, e.g. ticket = 42)",
        ),
        (normal is None, "no shape limit applies to this file"),
        ("max_lines" not in raw and "max_comment_share" not in raw, "raises no limit"),
        (
            not isinstance(lines, int) or isinstance(lines, bool) or not is_number(share),
            "max_lines must be a whole number, max_comment_share a fraction such as 0.3",
        ),
        (
            "max_comment_share" in raw and normal is not None and normal.comment_share is None,
            "a document has no comment limit",
        ),
    ]
    return next((message for failed, message in checks if failed), "")


def parse_entry(raw: dict[str, object], max_lines: int) -> Entry | str:
    """The entry, or what is wrong with it."""
    path = raw.get("path")
    if not isinstance(path, str) or not path:
        return "shape exception without a path"
    normal = normal_limits(path, max_lines)
    error = entry_error(raw, normal)
    if error or normal is None:
        return f"shape exception for {path}: {error}"
    raised = {key: float(str(raw[key])) for key in ("max_lines", "max_comment_share") if key in raw}
    limits = Limits(
        int(raised.get("max_lines", normal.lines)),
        raised.get("max_comment_share", normal.comment_share),
    )
    return Entry(path, normal, limits, raised, str(raw["reason"]), int(str(raw["ticket"])))


def load_entries(file: Path, max_lines: int) -> tuple[list[Entry], list[str]]:
    if not file.is_file():
        return [], []
    try:
        data = tomllib.loads(file.read_text(encoding="utf-8"))
    except tomllib.TOMLDecodeError as error:
        return [], [f"{file}: {error}"]
    raw_entries = data.get("exception", [])
    if not isinstance(raw_entries, list):
        return [], [f"{file}: expected [[exception]] tables"]
    entries: list[Entry] = []
    errors: list[str] = []
    for raw in raw_entries:
        parsed = parse_entry(raw, max_lines)
        if isinstance(parsed, str):
            errors.append(parsed)
        elif any(entry.path == parsed.path for entry in entries):
            errors.append(f"shape exception for {parsed.path}: listed twice")
        else:
            entries.append(parsed)
    return entries, errors


def obsolete(entry: Entry) -> list[str]:
    """The raised limits the file would keep without the entry."""
    path = Path(entry.path)
    if not path.is_file():
        return [f"shape exception for {entry.path}: the file does not exist; remove the entry"]
    lines, code, comments = measure(path)
    needed = {
        "max_lines": too_long(lines, entry.normal),
        "max_comment_share": too_chatty(code, comments, entry.normal),
    }
    return [
        f"shape exception for {entry.path}: {key} is no longer needed, the file is within "
        "the normal limit; remove it from the exceptions"
        for key in entry.raised
        if not needed[key]
    ]


def check_entries(entries: list[Entry]) -> list[str]:
    found = []
    for entry in entries:
        found += obsolete(entry) or problems(entry.path, Path(entry.path), entry.limits)
        raised = ", ".join(f"{key} {value:g}" for key, value in entry.raised.items())
        sys.stdout.write(
            f"shape exception: {entry.path} {raised} (#{entry.ticket}: {entry.reason})\n"
        )
    return found


def source_files(roots: list[str]) -> list[Path]:
    files = []
    for root in roots:
        for path in sorted(Path(root).rglob("*")):
            if path.suffix in SOURCE_SUFFIXES and not SKIP_DIRS.intersection(path.parts):
                files.append(path)
    return files


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(prog="check-shape.py")
    parser.add_argument("--max-file-lines", type=int, default=MAX_FILE_LINES, metavar="N")
    parser.add_argument("roots", nargs="*", metavar="dir")
    return parser.parse_args(argv)


def main(argv: list[str]) -> int:
    args = parse_args(argv)
    missing = [root for root in args.roots if not Path(root).is_dir()]
    if missing:
        sys.stderr.write(f"ERROR: not a directory: {', '.join(missing)}\n")
        return 2
    entries, found = load_entries(Path(EXCEPTIONS), args.max_file_lines)
    excepted = {Path(entry.path).resolve() for entry in entries}
    files = source_files(args.roots)
    for path in files + [Path(name) for name in DOC_LIMITS]:
        limits = normal_limits(path.as_posix(), args.max_file_lines)
        if path.resolve() not in excepted and path.is_file() and limits:
            found += problems(path.as_posix(), path, limits)
    found += check_entries(entries)
    for problem in found:
        sys.stderr.write(problem + "\n")
    if found:
        return 1
    sys.stdout.write(f"shape ok ({len(files)} files)\n")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
