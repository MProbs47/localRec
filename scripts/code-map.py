#!/usr/bin/env python3
"""Prints a compact map of the code, so an agent reads signatures before files.

usage: code-map.py map [<path> ...]
       code-map.py impact <base-commit>

map     every file in the source and test folders that scripts/layout.py
        names (or only those under the given paths): the project files it
        imports and its functions, classes and methods with line range and
        signature.
impact  the symbols changed since <base-commit>, each with its direct
        callers and callees, and the files that import the changed files.

Calls are matched by name, one hop, among the file itself and the project
files it imports. That misses dynamic dispatch and may name a namesake, so
the output says where to read first; it proves nothing and is no gate.

Python is read with the standard ast module. TypeScript is read by
code-map-ts.mjs with typescript-parser from each TypeScript part's
node_modules or its install unit's (after `just setup`); without it the
output names what is left out. An import by the package name of a
TypeScript part (`name/sub/path`) counts as one of `root/sub/path`. A
declared part it cannot read (scripts/readable.py) fails the run.
"""

import ast
import importlib
import json
import re
import subprocess
import sys
from dataclasses import dataclass, field
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
layout = importlib.import_module("layout")
code_map_parts = importlib.import_module("code_map_parts")
readable = importlib.import_module("readable")
TS_HELPER = Path(__file__).with_name("code-map-ts.mjs")
# A named tuple keeps the except clause the same under ruff for Python 3.12 and 3.14.
UNPARSABLE = (SyntaxError, ValueError)
# Files that only pass on what other files define.
BARRELS = {"__init__", "index"}
MAX_LISTED = 12
MAX_SIGNATURE = 160
HUNK = re.compile(r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@")
FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)
NOTE = "Name-based, one hop: where to read first, not a complete call graph."

Span = tuple[int, int]


@dataclass(frozen=True)
class Symbol:
    path: str
    name: str
    line: int
    end: int
    signature: str
    calls: frozenset[str] = frozenset()

    @property
    def short(self) -> str:
        return self.name.rpartition(".")[2]


@dataclass
class Source:
    imports: list[str] = field(default_factory=list)
    symbols: list[Symbol] = field(default_factory=list)


@dataclass
class Project:
    sources: dict[str, Source] = field(default_factory=dict)
    notes: list[str] = field(default_factory=list)

    def reach(self, path: str) -> set[str]:
        """The file, the files it imports, and what imported barrels pass on."""
        direct = self.sources[path].imports
        files = {path, *direct}
        for imported in direct:
            if Path(imported).stem in BARRELS:
                files.update(self.sources[imported].imports)
        return files


def shorten(text: str) -> str:
    flat = " ".join(text.split())
    return flat if len(flat) <= MAX_SIGNATURE else flat[: MAX_SIGNATURE - 3] + "..."


# ---------- Python ----------
def called_name(target: ast.expr) -> str | None:
    if isinstance(target, ast.Name):
        return target.id
    return target.attr if isinstance(target, ast.Attribute) else None


def function_symbol(path: str, node: ast.FunctionDef | ast.AsyncFunctionDef, owner: str) -> Symbol:
    returns = f" -> {ast.unparse(node.returns)}" if node.returns else ""
    calls = (called_name(call.func) for call in ast.walk(node) if isinstance(call, ast.Call))
    return Symbol(
        path,
        owner + node.name,
        min([decorator.lineno for decorator in node.decorator_list], default=node.lineno),
        node.end_lineno or node.lineno,
        shorten(f"def {node.name}({ast.unparse(node.args)}){returns}"),
        frozenset(name for name in calls if name),
    )


def python_symbols(path: str, tree: ast.Module) -> list[Symbol]:
    found = []
    for node in tree.body:
        if isinstance(node, FUNCTIONS):
            found.append(function_symbol(path, node, ""))
        elif isinstance(node, ast.ClassDef):
            bases = ", ".join(ast.unparse(base) for base in node.bases)
            head = f"class {node.name}({bases})" if bases else f"class {node.name}"
            end = node.end_lineno or node.lineno
            found.append(Symbol(path, node.name, node.lineno, end, shorten(head)))
            found += [
                function_symbol(path, item, f"{node.name}.")
                for item in node.body
                if isinstance(item, FUNCTIONS)
            ]
    return found


def importing_package(path: str) -> list[str]:
    """The package a file's relative imports start from, as segments."""
    names = code_map_parts.module_names(path)
    package = names[0].split(".") if names else []
    return package if Path(path).stem == "__init__" else package[:-1]


def imported_modules(path: str, tree: ast.Module) -> list[str]:
    """Dotted names the file may import, the more specific one first."""
    package = importing_package(path)
    names = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            names += [alias.name for alias in node.names]
        elif isinstance(node, ast.ImportFrom):
            above = package[: len(package) - node.level + 1] if node.level else []
            base = ".".join([*above, *([node.module] if node.module else [])])
            names += [f"{base}.{alias.name}".lstrip(".") for alias in node.names]
            names.append(base)
    return names


def read_python(files: list[str], project: Project) -> None:
    wanted = {}
    for path in files:
        try:
            tree = ast.parse(Path(path).read_text(encoding="utf-8"))
        except UNPARSABLE:
            project.notes.append(f"{path}: not parsed, left out")
            continue
        project.sources[path] = Source(symbols=python_symbols(path, tree))
        wanted[path] = imported_modules(path, tree)
    modules = {name: path for path in wanted for name in code_map_parts.module_names(path)}
    for path, names in wanted.items():
        found = {modules[name] for name in names if name in modules} - {path}
        project.sources[path].imports = sorted(found)


# ---------- TypeScript ----------
def parse_scripts(part: layout.Part | None, files: list[str]) -> dict | str:
    """The helper's reading of the files, or why there is none."""
    if part is None:
        return "the project has no TypeScript part (scripts/layout.py)"
    parser = part.installed(code_map_parts.TS_PARSER)
    if not parser.is_dir():
        return f"{parser.as_posix()} is missing (run `just setup`)"
    command, payload = ["node", str(TS_HELPER), str(part.manifest)], json.dumps(files)
    result = subprocess.run(command, input=payload, capture_output=True, text=True, check=False)  # noqa: S603
    if result.returncode != 0:
        return (result.stderr.strip().splitlines() or ["no output"])[-1]
    return json.loads(result.stdout)


def script_symbol(path: str, item: dict) -> Symbol:
    signature, calls = shorten(item["signature"]), frozenset(item["calls"])
    return Symbol(path, item["name"], item["line"], item["end"], signature, calls)


def script_source(path: str, data: dict, index: code_map_parts.ScriptIndex) -> Source:
    symbols = [script_symbol(path, item) for item in data["symbols"]]
    resolved = {index.resolve(path, spec) for spec in data["imports"]}
    return Source(sorted(found for found in resolved if found and found != path), symbols)


ScriptGroups = dict[layout.Part | None, list[str]]


def scripts_by_reader(files: dict[layout.Part, list[str]]) -> ScriptGroups:
    """The script files of all parts, grouped by the TypeScript part that reads them."""
    groups: ScriptGroups = {}
    for part, found in files.items():
        scripts = [path for path in found if path.endswith(code_map_parts.SCRIPT_SUFFIXES)]
        if scripts:
            groups.setdefault(code_map_parts.script_reader(part), []).extend(scripts)
    return groups


def read_scripts(groups: ScriptGroups, project: Project) -> None:
    known = frozenset(path for files in groups.values() for path in files)
    index = code_map_parts.ScriptIndex(known, code_map_parts.package_roots())
    for reader, files in groups.items():
        parsed = parse_scripts(reader, files)
        if isinstance(parsed, str):
            project.notes.append(f"{len(files)} TypeScript file(s) left out: {parsed}")
            continue
        project.sources.update(
            {path: script_source(path, data, index) for path, data in parsed.items()}
        )


# ---------- Graph ----------
def load() -> Project:
    readable.check(layout.parts())
    files = {part: code_map_parts.part_files(part) for part in layout.parts()}
    project = Project()
    every_file = [path for found in files.values() for path in found]
    read_python([path for path in every_file if path.endswith(".py")], project)
    read_scripts(scripts_by_reader(files), project)
    return project


def is_callable_name(name: str) -> bool:
    return not name.startswith("__") and name != "constructor"


def callees(project: Project, symbol: Symbol) -> list[Symbol]:
    return [
        other
        for path in sorted(project.reach(symbol.path))
        for other in project.sources[path].symbols
        if other != symbol and other.short in symbol.calls and is_callable_name(other.short)
    ]


def callers(project: Project, symbol: Symbol) -> list[Symbol]:
    if not is_callable_name(symbol.short):
        return []
    return [
        other
        for path in sorted(project.sources)
        if symbol.path in project.reach(path)
        for other in project.sources[path].symbols
        if other != symbol and symbol.short in other.calls
    ]


def listed(items: list[str]) -> str:
    more = len(items) - MAX_LISTED
    return ", ".join(items[:MAX_LISTED]) + (f", +{more} more" if more > 0 else "")


def refs(symbols: list[Symbol]) -> str:
    return listed([f"{symbol.path}:{symbol.line} {symbol.name}" for symbol in symbols])


# ---------- map ----------
def print_map(project: Project, paths: list[str]) -> None:
    prefixes = [path.rstrip("/") for path in paths]
    shown = [
        path
        for path in sorted(project.sources)
        if not prefixes or any(path == p or path.startswith(p + "/") for p in prefixes)
    ]
    print("## Code map\n")
    print("Line range and signature per symbol; `imports` names project files only.")
    for path in shown:
        source = project.sources[path]
        print(f"\n### {path}")
        if source.imports:
            print(f"imports: {listed(source.imports)}")
        for symbol in source.symbols:
            indent = "  " if "." in symbol.name else ""
            print(f"{indent}- {symbol.line}-{symbol.end} {symbol.signature}")
    if not shown:
        print("\nNo source files found.")


# ---------- impact ----------
def git(*args: str) -> str | None:
    result = subprocess.run(["git", *args], capture_output=True, text=True, check=False)  # noqa: S603, S607
    return result.stdout if result.returncode == 0 else None


def changed_spans(diff: str) -> dict[str, list[Span]]:
    """Changed line ranges of the new side per file; a pure deletion marks its line."""
    spans: dict[str, list[Span]] = {}
    path = ""
    for line in diff.splitlines():
        if line.startswith("+++ "):
            path = line[6:] if line.startswith("+++ b/") else ""
        elif path and (hunk := HUNK.match(line)):
            start = int(hunk[1])
            count = int(hunk[2]) if hunk[2] is not None else 1
            spans.setdefault(path, []).append((start, start + max(count, 1) - 1))
    return spans


def touched(source: Source, spans: list[Span]) -> tuple[list[Symbol], bool]:
    """The innermost symbols the spans overlap, and whether lines outside any remain."""
    hit = [
        symbol
        for symbol in source.symbols
        if any(start <= symbol.end and end >= symbol.line for start, end in spans)
    ]
    inner = [
        symbol
        for symbol in hit
        if not any(o != symbol and symbol.line <= o.line and o.end <= symbol.end for o in hit)
    ]
    outside = any(
        not any(symbol.line <= line <= symbol.end for symbol in source.symbols)
        for start, end in spans
        for line in range(start, end + 1)
    )
    return inner, outside


def print_file_impact(project: Project, path: str, spans: list[Span]) -> None:
    print(f"\n### {path}")
    importers = [
        other for other in sorted(project.sources) if path in project.sources[other].imports
    ]
    if importers:
        print(f"imported by: {listed(importers)}")
    symbols, outside = touched(project.sources[path], spans)
    for symbol in symbols:
        print(f"- {symbol.name} ({symbol.line}-{symbol.end}): {symbol.signature}")
        for label, others in (
            ("called by", callers(project, symbol)),
            ("calls", callees(project, symbol)),
        ):
            if others:
                print(f"  - {label}: {refs(others)}")
    if outside:
        print("- module-level lines changed")


def print_impact(project: Project, base: str) -> int:
    status = git("diff", "--name-status", "--no-renames", base, "--")
    diff = git("diff", "-U0", "--no-renames", base, "--")
    if status is None or diff is None:
        sys.stderr.write(f"ERROR: cannot compare {base} with the working tree\n")
        return 2
    spans = changed_spans(diff)
    print(f"## Impact map since {base}\n")
    print(NOTE)
    other = []
    for line in status.splitlines():
        state, _, path = line.partition("\t")
        if path in project.sources and path in spans:
            print_file_impact(project, path, spans[path])
        else:
            other.append(f"{path} (deleted)" if state == "D" else path)
    if other:
        print(f"\nOther changed files: {listed(other)}")
    if not status.strip():
        print("\nNo changes.")
    return 0


def main(argv: list[str]) -> int:
    command, args = (argv[0], argv[1:]) if argv else ("", [])
    if command not in {"map", "impact"} or (command == "impact" and len(args) != 1):
        sys.stderr.write("usage: code-map.py map [<path> ...] | impact <base-commit>\n")
        return 2
    project = load()
    status = 0
    if command == "map":
        print_map(project, args)
    else:
        status = print_impact(project, args[0])
    for note in project.notes:
        print(f"\nNote: {note}")
    return status


if __name__ == "__main__":
    sys.exit(layout.report_layout_errors(main, sys.argv[1:]))
