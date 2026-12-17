"""The files of the parts that scripts/layout.py names, and the imports between them."""

import json
import posixpath
import re
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path, PurePosixPath

import layout

SCRIPT_SUFFIXES = (".ts", ".tsx", ".mts", ".js", ".jsx", ".mjs")
SKIP_DIRS = {"node_modules", ".venv", "dist", ".next", "__pycache__"}
COMPILED_SUFFIX = re.compile(r"\.(mjs|js|jsx)$")
TS_PARSER = "typescript-parser"


def part_files(part: layout.Part) -> list[str]:
    """The files in the part's source and test folders, without installed or built ones."""
    return [
        path.as_posix()
        for folder in part.code_dirs
        for path in sorted(folder.rglob("*"))
        if path.is_file() and not SKIP_DIRS.intersection(path.parts)
    ]


def module_names(path: str) -> list[str]:
    """The dotted names a file can be imported by; the first is the usual one."""
    file = PurePosixPath(path)
    root = module_root(path)
    names = [dotted(file.relative_to(root)), dotted(file)] if root else [dotted(file)]
    return [name for name in names if name]


def module_root(path: str) -> str | None:
    """The source or test folder of a Python part that holds the file."""
    return next((root for root in python_module_roots() if path.startswith(f"{root}/")), None)


def python_module_roots() -> tuple[str, ...]:
    """The folders below which Python module names start (pytest's pythonpath)."""
    python = layout.parts_in(layout.PYTHON)
    return tuple(folder.as_posix() for part in python for folder in part.code_dirs)


def dotted(file: PurePosixPath) -> str:
    segments = list(file.with_suffix("").parts)
    if segments and segments[-1] == "__init__":
        segments.pop()
    return ".".join(segments)


def script_reader(part: layout.Part) -> layout.Part | None:
    """The TypeScript part whose parser reads the part's script files."""
    return part if part.lang == layout.TYPESCRIPT else first_typescript_part()


def first_typescript_part() -> layout.Part | None:
    return next(iter(layout.parts_in(layout.TYPESCRIPT)), None)


def package_roots() -> dict[str, str]:
    """Package name -> root, from the package.json of each TypeScript part."""
    parts = layout.parts_in(layout.TYPESCRIPT)
    named = ((package_name(part.manifest), part.root.as_posix()) for part in parts)
    return {name: root for name, root in named if name}


def package_name(manifest: Path) -> str | None:
    try:
        data = json.loads(manifest.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    name = data.get("name") if isinstance(data, dict) else None
    return name if isinstance(name, str) and name else None


@dataclass(frozen=True)
class ScriptIndex:
    """The TypeScript and JavaScript files an import may name, relative or by package name."""

    known: frozenset[str]
    packages: Mapping[str, str]

    def resolve(self, path: str, specifier: str) -> str | None:
        target = self.target(path, specifier)
        if target is None:
            return None
        return next((found for found in candidates(target) if found in self.known), None)

    def target(self, path: str, specifier: str) -> str | None:
        if specifier.startswith("."):
            return posixpath.normpath(posixpath.join(posixpath.dirname(path), specifier))
        return self.package_target(specifier)

    def package_target(self, specifier: str) -> str | None:
        """name/sub/path -> root/sub/path for the package of a TypeScript part."""
        for name, root in self.packages.items():
            if specifier == name or specifier.startswith(f"{name}/"):
                return posixpath.normpath(posixpath.join(root, specifier[len(name) :].lstrip("/")))
        return None


def candidates(target: str) -> list[str]:
    """The files an import of the target may mean, in the order a bundler tries them."""
    stem = COMPILED_SUFFIX.sub("", target)
    return [
        target,
        *(stem + suffix for suffix in SCRIPT_SUFFIXES),
        *(f"{target}/index{suffix}" for suffix in SCRIPT_SUFFIXES),
    ]
