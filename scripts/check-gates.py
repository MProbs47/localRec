#!/usr/bin/env python3
"""Fails when commits since <base> changed the gates themselves.

usage: check-gates.py <base-commit>

A change must turn green by changing the code, not the rules. Between <base>
and HEAD this rejects:

- any touched gate file (the lists below, and the tool configurations of
  every part; the architecture, its ADRs and the parts in docs/layout.toml
  change through /sandbox:plan). A rename or a deletion counts as a change;
- a new configuration file that a tool reads ahead of a protected one, in
  any folder (ruff.toml, pytest.ini, a nested biome.json, ...);
- a conftest.py that defines pytest hooks or loads plugins (fixtures are fine);
- more suppression markers than before (SUPPRESSION below);
- fewer test cases than before: a ticket adds or changes tests, never thins them.

Per part of docs/layout.toml at <base> (else the default parts): a TypeScript
part's tsconfig.json, stryker.config.json, vitest.integration.config.ts and
test-support/, a Python part's pyproject.toml and its tests' conftest.py.

In a part's pyproject.toml only the [tool.*] tables are protected and in a
package.json only "scripts" and the tool settings, so adding a dependency
stays possible.

A project extends the lists below in check-gates.toml at the repo root,
read from <base>; each key adds to the defaults, none removes one:

    protected_files = ["docs/runbook.md"]     # exact paths
    protected_prefixes = ["infra/"]           # path prefixes
    pyprojects = ["tools/lint/pyproject.toml"]  # only [tool.*] protected
    package_keys = ["overrides"]              # protected package.json keys
    source_specs = ["*.go"]                   # files scanned for tests and markers

Any other pyproject.toml is protected as a whole, and so is check-gates.toml.

The ticket loop runs the copy of this file from <base>, so a ticket cannot
switch the check off. Changing a gate on purpose is a human's commit.
"""

import ast
import json
import re
import subprocess
import sys
import tomllib
from collections.abc import Callable
from pathlib import Path, PurePosixPath
from types import ModuleType

Rule = tuple[Callable[[str], object], str]
Config = dict[str, list[str]]

CONFIG_FILE = "check-gates.toml"
LAYOUT_SCRIPT = "scripts/layout.py"
LAYOUT_FILE = "docs/layout.toml"
TYPESCRIPT_GATES = ("stryker.config.json", "tsconfig.json", "vitest.integration.config.ts")
REPO_GATES: Config = {
    "protected_prefixes": [
        ".claude/",
        ".devcontainer/",
        "docs/adr/",
        ".github/",
        ".gitlab/",
        "ops/",
        "scripts/",
    ],
    "protected_files": [
        ".copier-answers.yml",
        ".dockerignore",
        ".gitattributes",
        ".gitlab-ci.yml",
        ".gitleaks.toml",
        "AGENTS.md",
        "CLAUDE.md",
        CONFIG_FILE,
        "docs/architecture.md",
        "docs/architecture.toml",
        LAYOUT_FILE,
        "docs/operations.md",
        "Dockerfile",
        "justfile",
    ],
    "pyprojects": [],
    "package_keys": ["scripts", "knip", "jscpd", "overrides"],
    "source_specs": ["*.py", "*.ts", "*.tsx", "*.mts", "*.cts", "*.js", "*.jsx", "*.mjs", "*.cjs"],
}
# Configuration the tools pick up from any folder, often ahead of the
# protected file: a new one anywhere is a changed gate.
SHADOW_NAMES = {
    ".coveragerc",
    ".jscpd.json",
    ".mypy.ini",
    ".npmrc",
    ".pytest.ini",
    ".pytest.toml",
    ".ruff.toml",
    "mypy.ini",
    "pytest.ini",
    "pytest.toml",
    "ruff.toml",
    "setup.cfg",
    "tox.ini",
    "uv.toml",
}
SHADOW_STEMS = (
    "biome.",
    ".knip.",
    "knip.",
    "vite.config.",
    "vitest.config.",
    "vitest.workspace.",
)
SHELL_SPECS = ["*.sh", "*.bash"]
SUPPRESSION = (
    r"#\s*noqa|#\s*ruff:\s*noqa|type:\s*ignore|#\s*mypy:\s*ignore|pragma:\s*no\s*(cover|branch)"
    r"|#\s*nosec|biome-ignore|@ts-(ignore|expect-error|nocheck)|eslint-disable"
    r"|(v8|c8|istanbul)\s+ignore|jscpd:ignore|shellcheck\s+disable|nosemgrep|gitleaks:allow"
)
TEST_CASE = r"^\s*((async\s+)?def test_|(test|it)(\.\w+)*\()"


def git(*args: str) -> str | None:
    result = subprocess.run(["git", *args], capture_output=True, text=True, check=False)  # noqa: S603, S607
    return result.stdout if result.returncode == 0 else None


def layout_source(base: str) -> str:
    """scripts/layout.py as it is at <base>, else the copy next to this file."""
    source = git("show", f"{base}:{LAYOUT_SCRIPT}")
    if source is not None:
        return source
    return Path(__file__).with_name("layout.py").read_text(encoding="utf-8")


def load_layout(base: str) -> ModuleType:
    """Loaded from source: the ticket loop runs this file from stdin, without a folder."""
    module = ModuleType("layout")
    sys.modules["layout"] = module
    exec(compile(layout_source(base), LAYOUT_SCRIPT, "exec"), module.__dict__)  # noqa: S102
    return module


def base_parts(layout: ModuleType, base: str) -> tuple:
    """The parts as <base> declares them, so a ticket cannot move a gate through the layout."""
    declared = git("show", f"{base}:{LAYOUT_FILE}")
    return layout.default_parts() if declared is None else layout.layout_parts(declared)


def part_gates(layout: ModuleType, parts: tuple) -> Config:
    """The tool configurations of the parts, protected like the repo's own."""
    typescript = [part for part in parts if part.lang == layout.TYPESCRIPT]
    python = [part for part in parts if part.lang == layout.PYTHON]
    return merged(typescript_gates(typescript), python_gates(python))


def typescript_gates(parts: list) -> Config:
    return {
        "protected_prefixes": [f"{(part.root / 'test-support').as_posix()}/" for part in parts],
        "protected_files": [
            (part.root / name).as_posix() for part in parts for name in TYPESCRIPT_GATES
        ],
    }


def python_gates(parts: list) -> Config:
    return {
        "protected_files": [
            (folder / "conftest.py").as_posix() for part in parts for folder in part.test_dirs
        ],
        "pyprojects": [part.manifest.as_posix() for part in parts],
    }


def merged(first: Config, second: Config) -> Config:
    return {key: [*first.get(key, []), *second.get(key, [])] for key in {**first, **second}}


def default_config(layout: ModuleType, base: str) -> Config:
    return merged(REPO_GATES, part_gates(layout, base_parts(layout, base)))


def load_config(base: str, defaults: Config) -> Config:
    """The defaults, extended by check-gates.toml as it is at <base>."""
    text = git("show", f"{base}:{CONFIG_FILE}")
    extra = tomllib.loads(text) if text else {}
    for key, values in extra.items():
        if key not in defaults:
            raise ValueError(f"unknown key {key!r}")
        if not isinstance(values, list) or not all(isinstance(v, str) for v in values):
            raise ValueError(f"{key} must be a list of strings")
    return merged(defaults, extra)


def gate_config(base: str) -> Config:
    """Raises ValueError naming the file that cannot be read: the layout or CONFIG_FILE."""
    defaults = default_config(load_layout(base), base)
    try:
        return load_config(base, defaults)
    except ValueError as error:
        raise ValueError(f"{CONFIG_FILE}: {error}") from error


def pyproject_gates(text: str) -> object:
    return tomllib.loads(text).get("tool")


def package_gates(keys: list[str]) -> Callable[[str], object]:
    def extract(text: str) -> object:
        data = json.loads(text)
        return {key: data.get(key) for key in keys}

    return extract


def conftest_gates(text: str) -> object:
    """The pytest hooks and plugin lists a conftest.py defines."""
    hooks = []
    for node in ast.walk(ast.parse(text)):
        if isinstance(node, ast.FunctionDef | ast.AsyncFunctionDef) and node.name.startswith(
            "pytest_"
        ):
            hooks.append(ast.dump(node))
        elif isinstance(node, ast.Name) and node.id == "pytest_plugins":
            hooks.append("pytest_plugins")
    return sorted(hooks)


def partial_rule(path: str, config: Config) -> Rule | None:
    """The protected part of a file that may otherwise change, if it has one."""
    name = PurePosixPath(path).name
    if path in config["pyprojects"]:
        return pyproject_gates, "[tool.*] tables"
    if name == "package.json":
        return package_gates(config["package_keys"]), '"scripts" or tool settings'
    if name == "conftest.py":
        return conftest_gates, "pytest hooks or plugins"
    return None


def partial_change(path: str, base: str, rule: Rule) -> str | None:
    extract, label = rule
    before = git("show", f"{base}:{path}")
    after = git("show", f"HEAD:{path}")
    if after is None:
        return None if before is None else f"{path} (deleted)"
    if before is None:
        before = "{}" if path.endswith(".json") else ""
    return f"{path} ({label})" if extract(before) != extract(after) else None


def is_protected(path: str, config: Config) -> bool:
    name = PurePosixPath(path).name
    return (
        path in config["protected_files"]
        or path.startswith(tuple(config["protected_prefixes"]))
        or name in SHADOW_NAMES
        or name.startswith(SHADOW_STEMS)
        or (name == "pyproject.toml" and path not in config["pyprojects"])
    )


def touched_gates(base: str, changed: list[str], config: Config) -> list[str]:
    touched = []
    for path in changed:
        if is_protected(path, config):
            touched.append(path)
            continue
        rule = partial_rule(path, config)
        finding = partial_change(path, base, rule) if rule else None
        if finding:
            touched.append(finding)
    return touched


def count(pattern: str, rev: str, specs: list[str]) -> int:
    found = git("grep", "-IEoh", pattern, rev, "--", *specs)
    return len(found.splitlines()) if found else 0


def lost_tests(base: str, specs: list[str]) -> str | None:
    before, after = count(TEST_CASE, base, specs), count(TEST_CASE, "HEAD", specs)
    return f"{before} test cases before, {after} now" if after < before else None


def added_suppressions(base: str, specs: list[str]) -> list[str]:
    """Added lines that carry a marker, when HEAD has more markers than <base>."""
    if count(SUPPRESSION, "HEAD", specs) <= count(SUPPRESSION, base, specs):
        return []
    diff = git("diff", "-U0", "--no-renames", base, "HEAD", "--", *specs) or ""
    marker = re.compile(SUPPRESSION)
    path = ""
    lines = []
    for line in diff.splitlines():
        if line.startswith("+++ "):
            path = line[6:]
        elif line.startswith("+") and marker.search(line):
            lines.append(f"{path}: {line[1:].strip()}")
    return lines


def write_list(header: str, items: list[str]) -> None:
    sys.stderr.write(header)
    for item in items:
        sys.stderr.write(f"  {item}\n")


def report(touched: list[str], suppressed: list[str], lost: str | None) -> int:
    report_lost_tests(lost)
    report_touched_gates(touched)
    report_suppressions(suppressed)
    if touched or suppressed or lost:
        return 1
    sys.stdout.write("gates untouched\n")
    return 0


def report_lost_tests(lost: str | None) -> None:
    if lost:
        sys.stderr.write(
            f"Test cases were removed ({lost}); restore them. A ticket that removes "
            "behaviour together with its tests is a human's commit.\n"
        )


def report_touched_gates(touched: list[str]) -> None:
    if touched:
        write_list(
            "Gate files were changed; revert these changes and fix the code instead:\n", touched
        )


def report_suppressions(suppressed: list[str]) -> None:
    if suppressed:
        write_list(
            "Suppressions were added; remove them and fix the code instead "
            "(if the ticket cannot be done without one, stop and say so):\n",
            suppressed,
        )


def check(base: str, changed: list[str], config: Config) -> int:
    touched = touched_gates(base, changed, config)
    suppressed = added_suppressions(base, config["source_specs"] + SHELL_SPECS)
    return report(touched, suppressed, lost_tests(base, config["source_specs"]))


def main(argv: list[str]) -> int:
    if len(argv) != 1:
        sys.stderr.write("usage: check-gates.py <base-commit>\n")
        return 2
    base = argv[0]
    changed = git("diff", "--name-only", "--no-renames", base, "HEAD")
    if changed is None:
        sys.stderr.write(f"ERROR: cannot compare {base} with HEAD\n")
        return 2
    try:
        config = gate_config(base)
    except ValueError as error:
        sys.stderr.write(f"ERROR: {error}\n")
        return 2
    return check(base, changed.splitlines(), config)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
