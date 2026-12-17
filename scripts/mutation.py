#!/usr/bin/env python3
"""Mutation testing of the code changed since a commit; prints a JSON report.

usage: mutation.py <base-commit>

Mutates only what changed since <base-commit>, in each part that
scripts/layout.py names: in a Python part the changed functions and methods
in its source (mutmut, run in the part's root), in a TypeScript part the
changed lines in its source (Stryker, run in the part's root, from the
part's node_modules or its install unit's). Each mutant is a small planted
fault; the fast tests run against it. The report lists the mutants no test
noticed, each with its part:

    {"base": "...", "counts": {"total": 9, "killed": 6, "survived": 2,
     "no-coverage": 1, "timeout": 0}, "listed": 3, "notes": [],
     "mutants": [{"id": "...", "stack": "python", "part": "python",
                  "file": "src/...", "line": 12, "symbol": "gross",
                  "status": "survived", "mutation": "<what was changed>"}]}

"survived": a test ran the line and did not notice. "no-coverage": no test
ran it. At most MAX_LISTED mutants are listed, survived first;
"counts" always holds all of them. When a part is left out (mutmut fails or
checks none of the mutants it made in the part's mutants/, Stryker is
missing or writes no report), "notes" names the part and says why. A
declared part the checks cannot read (scripts/readable.py) fails the run.

The report is evidence for a reviewer, not a score and not a gate: some
mutants change nothing a user could observe. Exit code 0 whenever the
report was written, also with surviving mutants.
"""

import hashlib
import importlib.util
import json
import re
import shutil
import subprocess
import sys
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from types import ModuleType
from typing import Any

sys.path.insert(0, str(Path(__file__).parent))
layout = importlib.import_module("layout")
code_map_parts = importlib.import_module("code_map_parts")
MAX_LISTED = 10
STRYKER_IN_NODE_MODULES = ".bin/stryker"
STRYKER_REPORT = Path("reports") / "mutation.json"
MUTMUT_DIR = "mutants"
TEST_FILE = re.compile(r"(^|/)(tests?/|test_[^/]*\.py$|conftest\.py$)|\.test\.[cm]?[jt]sx?$")
MUTMUT_STATUS = {
    "survived": "survived",
    "no tests": "no-coverage",
    "timeout": "timeout",
}
STRYKER_STATUS = {
    "Survived": "survived",
    "NoCoverage": "no-coverage",
    "Timeout": "timeout",
}
STRYKER_SKIPPED = {"Ignored", "CompileError", "RuntimeError", "Pending"}
COUNTED = ("killed", "survived", "no-coverage", "timeout")

Mutant = dict[str, Any]
Spans = dict[str, list[tuple[int, int]]]
Patterns = dict[str, tuple[str, str, int]]
MutantsAndNotes = tuple[list[Mutant], list[str]]


@dataclass(frozen=True)
class Change:
    """What changed since the base commit, as scripts/code-map.py reads it."""

    maps: ModuleType
    project: Any
    spans: Spans


def code_map() -> ModuleType:
    """scripts/code-map.py, which already knows the changed lines and their symbols."""
    path = Path(__file__).with_name("code-map.py")
    spec = importlib.util.spec_from_file_location("code_map", path)
    if spec is None or spec.loader is None:
        raise ImportError(str(path))
    module = importlib.util.module_from_spec(spec)
    sys.modules["code_map"] = module
    spec.loader.exec_module(module)
    return module


def run(command: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(command, cwd=cwd, capture_output=True, text=True, check=False)  # noqa: S603


def last_line(result: subprocess.CompletedProcess[str]) -> str:
    lines = (result.stderr.strip() or result.stdout.strip()).splitlines()
    return lines[-1] if lines else f"exit code {result.returncode}"


def left_out(part: layout.Part) -> str:
    return f"Part {part.name} ({part.lang}) left out"


# ---------- Python: mutmut in the part's root ----------
def mutmut(part: layout.Part, *args: str) -> subprocess.CompletedProcess[str]:
    return run(["uv", "run", "--locked", "mutmut", *args], cwd=part.root)


def mutmut_name(symbol: Any) -> str:
    if symbol.signature.startswith("class "):
        return f"xǁ{symbol.name}ǁ"
    owner, _, name = symbol.name.rpartition(".")
    return f"xǁ{owner}ǁ{name}" if owner else f"x_{name}"


def mutmut_patterns(part: layout.Part, change: Change) -> Patterns:
    """mutmut name pattern -> (file, symbol, line) for every changed function in the source."""
    patterns = {}
    for path, lines in change.spans.items():
        source = change.project.sources.get(path)
        if source is None or not part.in_source(path) or not path.endswith(".py"):
            continue
        module = code_map_parts.module_names(path)[0]
        for symbol in change.maps.touched(source, lines)[0]:
            patterns[f"{module}.{mutmut_name(symbol)}"] = (
                path,
                symbol.name,
                symbol.line,
            )
    return patterns


def mutmut_mutation(part: layout.Part, name: str) -> str:
    shown = mutmut(part, "show", name)
    diff = [
        line
        for line in shown.stdout.splitlines()
        if line[:1] in "+-" and line[:3] not in {"+++", "---"}
    ]
    return "\n".join(diff) or "(diff not available)"


def mutmut_ready(part: layout.Part) -> bool:
    if shutil.which("uv") is None or not part.manifest.is_file():
        return False
    return "[tool.mutmut]" in part.manifest.read_text(encoding="utf-8")


def forget_mutmut_results(part: layout.Part) -> None:
    """mutmut keeps results per function and would not see that only the tests changed."""
    shutil.rmtree(part.root / MUTMUT_DIR, ignore_errors=True)


def mutmut_mutant(part: layout.Part, line: str, patterns: Patterns) -> Mutant | None:
    name, _, status = line.strip().partition(": ")
    owner = next((pattern for pattern in patterns if name.startswith(pattern)), None)
    if owner is None or not status:
        return None
    file, symbol, number = patterns[owner]
    reported = MUTMUT_STATUS.get(status, "killed" if status == "killed" else "skipped")
    return {
        "id": name,
        "stack": layout.PYTHON,
        "part": part.name,
        "file": file,
        "line": number,
        "symbol": symbol,
        "status": reported,
    }


def mutmut_results(part: layout.Part, patterns: Patterns) -> list[Mutant]:
    results = mutmut(part, "results", "--all", "true")
    found = (mutmut_mutant(part, line, patterns) for line in results.stdout.splitlines())
    return [mutant for mutant in found if mutant]


def mutmut_notes(
    part: layout.Part, found: list[Mutant], started: subprocess.CompletedProcess[str]
) -> list[str]:
    """Why mutmut checked nothing: a failed setup run still lists every mutant, as "not checked"."""
    checked = sum(1 for mutant in found if mutant["status"] in COUNTED)
    if checked or (not found and started.returncode == 0):
        return []
    reason = last_line(started)
    if not found:
        return [f"{left_out(part)}: mutmut failed ({reason})"]
    return [
        f"{left_out(part)}: mutmut checked none of {len(found)} mutant(s) ({reason});"
        " do the tests read files outside source_paths and tests/? List them in"
        " also_copy under [tool.mutmut]"
    ]


def python_mutants(part: layout.Part, change: Change) -> MutantsAndNotes:
    patterns = mutmut_patterns(part, change)
    if not patterns:
        return [], []
    if not mutmut_ready(part):
        missing = f"the [tool.mutmut] table in {part.manifest.as_posix()}"
        return [], [f"{left_out(part)}: uv or {missing} is missing"]
    forget_mutmut_results(part)
    started = mutmut(part, "run", *(f"{pattern}*" for pattern in patterns))
    found = mutmut_results(part, patterns)
    return found, mutmut_notes(part, found, started)


# ---------- TypeScript: Stryker in the part's root ----------
def stryker_ranges(part: layout.Part, spans: Spans) -> list[str]:
    return [
        f"{Path(path).relative_to(part.root).as_posix()}:{start}-{end}"
        for path, lines in sorted(spans.items())
        if part.in_source(path) and not TEST_FILE.search(path) and re.search(r"\.[cm]?tsx?$", path)
        for start, end in lines
    ]


def mutated_text(line: str, start: dict[str, int], end: dict[str, int]) -> str:
    if start["line"] != end["line"]:
        return line.strip() + " ..."
    return line[start["column"] - 1 : end["column"] - 1]


@dataclass(frozen=True)
class StrykerFile:
    """A file of a part's Stryker report; Stryker names it relative to the part's root."""

    part: layout.Part
    path: str
    source: list[str]

    @property
    def file(self) -> str:
        return (self.part.root / self.path).as_posix()

    def mutation(self, raw: dict[str, Any]) -> str:
        start, end = raw["location"]["start"], raw["location"]["end"]
        line = self.source[start["line"] - 1] if start["line"] <= len(self.source) else ""
        original = mutated_text(line, start, end)
        return f"{raw['mutatorName']}: `{original}` replaced with `{raw.get('replacement', '')}`"

    def mutant(self, raw: dict[str, Any]) -> Mutant:
        start, mutation = raw["location"]["start"], self.mutation(raw)
        digest = hashlib.sha256(
            f"{self.file}:{start['line']}:{start['column']}:{mutation}".encode()
        )
        return {
            "id": f"ts-{digest.hexdigest()[:10]}",
            "stack": layout.TYPESCRIPT,
            "part": self.part.name,
            "file": self.file,
            "line": start["line"],
            "symbol": "",
            "status": STRYKER_STATUS.get(str(raw["status"]), "killed"),
            "mutation": mutation,
        }


def stryker_report_mutants(part: layout.Part) -> list[Mutant]:
    report = json.loads((part.root / STRYKER_REPORT).read_text(encoding="utf-8"))
    return [
        StrykerFile(part, path, entry["source"].splitlines()).mutant(raw)
        for path, entry in sorted(report["files"].items())
        for raw in entry["mutants"]
        if raw["status"] not in STRYKER_SKIPPED
    ]


def run_stryker(
    part: layout.Part, stryker: Path, ranges: list[str]
) -> subprocess.CompletedProcess[str]:
    (part.root / STRYKER_REPORT).unlink(missing_ok=True)
    mutate = ["--mutate", ",".join(ranges), "--logLevel", "warn"]
    return run([str(stryker.absolute()), "run", *mutate], cwd=part.root)


def script_mutants(part: layout.Part, change: Change) -> MutantsAndNotes:
    ranges = stryker_ranges(part, change.spans)
    if not ranges:
        return [], []
    stryker = part.installed(STRYKER_IN_NODE_MODULES)
    if not stryker.is_file():
        return [], [f"{left_out(part)}: {stryker.as_posix()} is missing (run `just setup`)"]
    started = run_stryker(part, stryker, ranges)
    if not (part.root / STRYKER_REPORT).is_file():
        return [], [f"{left_out(part)}: Stryker wrote no report ({last_line(started)})"]
    return stryker_report_mutants(part), []


# ---------- All parts ----------
MUTATORS: dict[str, Callable[[layout.Part, Change], MutantsAndNotes]] = {
    layout.PYTHON: python_mutants,
    layout.TYPESCRIPT: script_mutants,
}


def part_mutants(change: Change) -> MutantsAndNotes:
    """The mutants and notes of every part, in part order."""
    found: list[Mutant] = []
    notes: list[str] = []
    for part in layout.parts():
        part_found, part_notes = MUTATORS[part.lang](part, change)
        found += part_found
        notes += part_notes
    return found, notes


# ---------- Report ----------
def open_mutants(found: list[Mutant]) -> list[Mutant]:
    """The mutants no test noticed: survived first, then by file and line."""
    open_ones = [mutant for mutant in found if mutant["status"] in {"survived", "no-coverage"}]
    return sorted(
        open_ones,
        key=lambda mutant: (
            mutant["status"] != "survived",
            str(mutant["file"]),
            mutant["line"],
        ),
    )


def describe_python_mutants(listed: list[Mutant]) -> None:
    """mutmut shows a Python mutant's change only when asked, in the mutant's part."""
    parts = {part.name: part for part in layout.parts()}
    for mutant in listed:
        if mutant["stack"] == layout.PYTHON:
            mutant["mutation"] = mutmut_mutation(parts[mutant["part"]], str(mutant["id"]))


def build_report(base: str, found: list[Mutant], notes: list[str]) -> dict[str, Any]:
    counts = {
        status: sum(1 for mutant in found if mutant["status"] == status) for status in COUNTED
    }
    listed = open_mutants(found)[:MAX_LISTED]
    describe_python_mutants(listed)
    return {
        "base": base,
        "counts": {"total": sum(counts.values()), **counts},
        "listed": len(listed),
        "notes": notes,
        "mutants": listed,
    }


def main(argv: list[str]) -> int:
    if len(argv) != 1:
        sys.stderr.write("usage: mutation.py <base-commit>\n")
        return 2
    base = argv[0]
    maps = code_map()
    diff = maps.git("diff", "-U0", "--no-renames", base, "--")
    if diff is None:
        sys.stderr.write(f"ERROR: cannot compare {base} with the working tree\n")
        return 2
    change = Change(maps, maps.load(), maps.changed_spans(diff))
    found, notes = part_mutants(change)
    report = build_report(base, found, [*change.project.notes, *notes])
    print(json.dumps(report, indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(layout.report_layout_errors(main, sys.argv[1:]))
