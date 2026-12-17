#!/usr/bin/env python3
"""Fails when a building block imports one it is not allowed to.

usage: check-architecture.py [<file>]      (default: docs/architecture.toml)

The file names the building blocks of docs/architecture.md as folders under
[blocks] and the imports allowed between them under [allowed]; its comment
holds an example. A file belongs to the block with the longest matching
path. Imports inside a block are free, and so are files in no block.

Only direct imports between project files count, as scripts/code-map.py
reads them. An empty or missing file passes. A path that does not exist
fails, so a typo cannot free a block. Imports across the parts that
scripts/layout.py names count like any other. A block with TypeScript files
needs typescript-parser in the node_modules of each TypeScript part or its
install unit, or the check fails, and so does a declared part the checks
cannot read (scripts/readable.py).
"""

import importlib.util
import sys
import tomllib
from pathlib import Path
from types import ModuleType

import layout

DEFAULT = "docs/architecture.toml"
SCRIPT_SUFFIXES = (".ts", ".tsx", ".mts", ".js", ".jsx", ".mjs")


def code_map() -> ModuleType:
    path = Path(__file__).with_name("code-map.py")
    spec = importlib.util.spec_from_file_location("code_map", path)
    if spec is None or spec.loader is None:
        raise ImportError(str(path))
    module = importlib.util.module_from_spec(spec)
    sys.modules["code_map"] = module
    spec.loader.exec_module(module)
    return module


def read_rules(path: Path) -> tuple[dict[str, str], dict[str, set[str]]]:
    """(path prefix -> block, block -> blocks it may import); raises ValueError."""
    data = tomllib.loads(path.read_text(encoding="utf-8")) if path.is_file() else {}
    unknown = set(data) - {"blocks", "allowed"}
    if unknown:
        raise ValueError(f"unknown table {sorted(unknown)[0]!r}")
    blocks, allowed = data.get("blocks", {}), data.get("allowed", {})
    owner: dict[str, str] = {}
    for block, paths in blocks.items():
        if not isinstance(paths, list) or not all(isinstance(item, str) for item in paths):
            raise ValueError(f"blocks.{block} must be a list of paths")
        for item in paths:
            prefix = item.rstrip("/")
            if prefix in owner:
                raise ValueError(f"{prefix} is in two blocks: {owner[prefix]} and {block}")
            owner[prefix] = block
    for block, targets in allowed.items():
        names = [block, *targets] if isinstance(targets, list) else [block, targets]
        missing = [name for name in names if name not in blocks]
        if missing or not isinstance(targets, list):
            raise ValueError(
                f"allowed.{block}: {missing[0] if missing else 'not a list'} is no block"
            )
    return owner, {block: set(targets) for block, targets in allowed.items()}


def block_of(path: str, owner: dict[str, str]) -> str | None:
    matches = [prefix for prefix in owner if path == prefix or path.startswith(prefix + "/")]
    return owner[max(matches, key=len)] if matches else None


def violations(
    sources: dict[str, list[str]], owner: dict[str, str], allowed: dict[str, set[str]]
) -> list[str]:
    found = []
    for path in sorted(sources):
        block = block_of(path, owner)
        for imported in sources[path]:
            target = block_of(imported, owner)
            if block and target and target != block and target not in allowed.get(block, set()):
                found.append(
                    f'{path} imports {imported}: block "{block}" may not import "{target}"'
                )
    return found


def main(argv: list[str]) -> int:
    rules = Path(argv[0] if argv else DEFAULT)
    try:
        owner, allowed = read_rules(rules)
    except (ValueError, tomllib.TOMLDecodeError) as error:
        sys.stderr.write(f"ERROR: {rules}: {error}\n")
        return 2
    if not owner:
        sys.stdout.write("architecture ok (no building blocks declared)\n")
        return 0
    missing = sorted(prefix for prefix in owner if not Path(prefix).exists())
    if missing:
        sys.stderr.write(f"ERROR: {rules}: no such file or folder: {', '.join(missing)}\n")
        return 2
    project = code_map().load()
    unread = [note for note in project.notes if "left out" in note]
    scripts_declared = any(
        prefix.endswith(SCRIPT_SUFFIXES) or any(Path(prefix).rglob(f"*{suffix}"))
        for prefix in owner
        for suffix in SCRIPT_SUFFIXES
    )
    if unread and (scripts_declared or any("TypeScript" not in note for note in unread)):
        sys.stderr.write("ERROR: cannot check the building blocks:\n")
        for note in unread:
            sys.stderr.write(f"  {note}\n")
        return 2
    sources = {path: source.imports for path, source in project.sources.items()}
    found = violations(sources, owner, allowed)
    for line in found:
        sys.stderr.write(f"{line}\n")
    if found:
        sys.stderr.write(
            f"The allowed imports are in {rules}; it changes through /sandbox:plan, not a ticket.\n"
        )
        return 1
    sys.stdout.write(f"architecture ok ({len(set(owner.values()))} building blocks)\n")
    return 0


if __name__ == "__main__":
    sys.exit(layout.report_layout_errors(main, sys.argv[1:]))
