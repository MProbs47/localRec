#!/usr/bin/env python3
"""Fails when a declared part's tool configuration leaves one of its source
folders out, or its install unit's .npmrc lacks the supply-chain settings.

usage: check-tool-configs.py

For each part that docs/layout.toml declares, in the part's root:
- a TypeScript part: coverage.include in vitest.config.ts, project in
  knip.json (knip's default: every file) and mutate in stryker.config.json;
- a Python part: pytest's --cov=<folder> in addopts or source under
  [tool.coverage.run] in pyproject.toml.
Each must name every source folder: a pattern that starts with the folder
(src/**, src/**/*.ts) or with ** names it; a negated one (!...) does not.
And every install unit with a TypeScript part holds an .npmrc with
ignore-scripts=true and min-release-age of MIN_RELEASE_AGE days or more,
because npm ignores the .npmrc of a workspace member. Without a layout
file nothing is checked, as in v1.11.1.
"""

import json
import re
import shlex
import sys
import tomllib
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

import layout

MIN_RELEASE_AGE = 7
NPMRC = ".npmrc"
VITEST_COVERAGE_INCLUDE = re.compile(r"coverage\s*:\s*\{[^}]*?\binclude\s*:\s*\[([^\]]*)\]")
QUOTED = re.compile(r"""["']([^"']+)["']""")


@dataclass(frozen=True)
class ToolConfig:
    """One tool's configuration file in a part's root, and the patterns it names."""

    file: str
    setting: str
    patterns: Callable[[str], list[str]]


def vitest_coverage(text: str) -> list[str]:
    found = VITEST_COVERAGE_INCLUDE.search(text)
    return QUOTED.findall(found[1]) if found else []


def json_list(text: str, key: str, default: list[str]) -> list[str]:
    document = json.loads(text)
    if not isinstance(document, dict):
        raise ValueError("not a JSON object")
    value = document.get(key, default)
    return value if isinstance(value, list) else [value]


def knip_project(text: str) -> list[str]:
    return json_list(text, "project", ["**"])


def stryker_mutate(text: str) -> list[str]:
    return json_list(text, "mutate", [])


def python_coverage(text: str) -> list[str]:
    document = tomllib.loads(text)
    tool = document.get("tool", {})
    addopts = tool.get("pytest", {}).get("ini_options", {}).get("addopts", [])
    options = shlex.split(addopts) if isinstance(addopts, str) else addopts
    covered = [option.removeprefix("--cov=") for option in options if option.startswith("--cov=")]
    return [*covered, *tool.get("coverage", {}).get("run", {}).get("source", [])]


TOOL_CONFIGS = {
    layout.TYPESCRIPT: (
        ToolConfig("vitest.config.ts", "coverage.include", vitest_coverage),
        ToolConfig("knip.json", "project", knip_project),
        ToolConfig("stryker.config.json", "mutate", stryker_mutate),
    ),
    layout.PYTHON: (ToolConfig("pyproject.toml", "--cov / coverage source", python_coverage),),
}


def names_folder(pattern: str, folder: str) -> bool:
    pattern = pattern.removeprefix("./").rstrip("/")
    return pattern.startswith("**") or pattern == folder or pattern.startswith(f"{folder}/")


def left_out(patterns: list[str], folders: tuple[str, ...]) -> list[str]:
    named = [pattern for pattern in patterns if not pattern.startswith("!")]
    return [folder for folder in folders if not any(names_folder(p, folder) for p in named)]


def config_problem(part: layout.Part, config: ToolConfig) -> str | None:
    path = part.root / config.file
    if not path.is_file():
        return f"{path.as_posix()} is missing"
    try:
        patterns = config.patterns(path.read_text(encoding="utf-8"))
    except ValueError as error:
        return f"{path.as_posix()} cannot be read: {error}"
    missing = ", ".join(left_out(patterns, part.src))
    return f"{path.as_posix()}: {config.setting} leaves out {missing}" if missing else None


def part_problems(part: layout.Part) -> list[str]:
    found = (config_problem(part, config) for config in TOOL_CONFIGS[part.lang])
    return [f"part {part.name!r}: {problem}" for problem in found if problem]


def npmrc_settings(path: Path) -> dict[str, str]:
    lines = (line.strip() for line in path.read_text(encoding="utf-8").splitlines())
    pairs = (line.partition("=") for line in lines if line and line[0] not in "#;")
    return {key.strip(): value.strip() for key, _, value in pairs}


def release_age_problem(settings: dict[str, str]) -> str | None:
    age = settings.get("min-release-age", "")
    if age.isdigit() and int(age) >= MIN_RELEASE_AGE:
        return None
    return f"min-release-age is {age or 'missing'}, needs {MIN_RELEASE_AGE} or more"


def npmrc_problems(install_unit: Path) -> list[str]:
    path = install_unit / NPMRC
    if not path.is_file():
        return [f"{path.as_posix()} is missing (ignore-scripts, min-release-age)"]
    settings = npmrc_settings(path)
    found = [release_age_problem(settings)]
    if settings.get("ignore-scripts") != "true":
        found.append("ignore-scripts=true is missing")
    return [f"{path.as_posix()}: {problem}" for problem in found if problem]


def problems(parts: tuple[layout.Part, ...]) -> list[str]:
    units = dict.fromkeys(part.install_unit for part in parts if part.lang == layout.TYPESCRIPT)
    found = [problem for part in parts for problem in part_problems(part)]
    return found + [problem for unit in units for problem in npmrc_problems(unit)]


def main(argv: list[str]) -> int:
    if argv:
        sys.stderr.write("usage: check-tool-configs.py\n")
        return 2
    if not layout.declared():
        sys.stdout.write("tool configs not checked (no docs/layout.toml)\n")
        return 0
    found = problems(layout.parts())
    for problem in found:
        sys.stderr.write(f"ERROR: {problem}\n")
    if found:
        return 1
    sys.stdout.write(f"tool configs ok ({layout.part_names(layout.parts())})\n")
    return 0


if __name__ == "__main__":
    sys.exit(layout.report_layout_errors(main, sys.argv[1:]))
