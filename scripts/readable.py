#!/usr/bin/env python3
"""Whether the checks can read the parts that docs/layout.toml declares.

usage: readable.py <part>   (exit code 2 and an ERROR line with the reason)
Unreadable: the root is missing or holds no package.json / pyproject.toml,
a TypeScript part has no node_modules (own or install unit's), or a source
folder holds no file. Default parts (no layout file) are not checked.
"""

import sys
from collections.abc import Callable, Iterable
from pathlib import Path

import layout


def missing_root(part: layout.Part) -> str | None:
    return None if part.root.is_dir() else f"its root {part.root.as_posix()} is missing"


def missing_manifest(part: layout.Part) -> str | None:
    if part.manifest.is_file():
        return None
    return f"its root {part.root.as_posix()} holds no {part.manifest.name} (lang = {part.lang!r})"


def missing_packages(part: layout.Part) -> str | None:
    if part.lang != layout.TYPESCRIPT or any(map(Path.is_dir, part.package_folders)):
        return None
    folders = " or ".join(dict.fromkeys(folder.as_posix() for folder in part.package_folders))
    return f"{folders} is missing (run `just setup`)"


def empty_source(part: layout.Part) -> str | None:
    empty = [folder.as_posix() for folder in part.source_dirs if not holds_file(folder)]
    return f"the source folder {empty[0]} holds no file" if empty else None


def holds_file(folder: Path) -> bool:
    return folder.is_dir() and any(path.is_file() for path in folder.rglob("*"))


REASONS: tuple[Callable[[layout.Part], str | None], ...] = (
    missing_root,
    missing_manifest,
    missing_packages,
    empty_source,
)


def problem(part: layout.Part) -> str | None:
    """Why the checks cannot read the part, the first reason found; None when they can."""
    return next((reason for find in REASONS if (reason := find(part))), None)


def problems(parts: Iterable[layout.Part]) -> list[tuple[layout.Part, str]]:
    return [(part, reason) for part in parts if (reason := problem(part))]


def check(parts: Iterable[layout.Part]) -> None:
    """Raises LayoutError naming each declared part the checks cannot read, and why."""
    if not layout.declared():
        return
    found = [f"part {part.name!r} cannot be checked: {why}" for part, why in problems(parts)]
    if found:
        raise layout.layout_error("; ".join(found))


def main(argv: list[str]) -> int:
    if len(argv) != 1:
        sys.stderr.write("usage: readable.py <part>\n")
        return 2
    named = [part for part in layout.parts() if part.name == argv[0]]
    if not named:
        raise layout.layout_error(f"no part is named {argv[0]!r}")
    check(named)
    return 0


if __name__ == "__main__":
    sys.exit(layout.report_layout_errors(main, sys.argv[1:]))
