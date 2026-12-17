#!/usr/bin/env python3
"""The parts of the repo: where the checks find source, tests and tools.

usage: layout.py --roots | --install-units | --script-linter | --stack-gaps
Tab-separated lines (name, language, folder): each part and its root, each
install unit (named after its first part) and its folder with the lock file,
or the first Python part, whose Ruff lints scripts/ (none when one has root .);
or (stack, language, wider stack): each language of the parts that `stack` leaves out.

docs/layout.toml declares the parts, one [[part]] table each:

    [[part]]
    name = "web"                 # unique
    lang = "typescript"          # typescript | python
    root = "apps/web"            # holds package.json or pyproject.toml
    src = ["app", "lib"]         # relative to root, at least one
    tests = []                   # relative to root; optional
    install = "."                # folder with the lock file; default root

A Python part installs in its root, no two parts share a root or a source or
test folder, and each language of `stack` in .copier-answers.yml has a part
(Copier renders its files); with deploy=single-vm the parts are the default
ones. Breaking a rule fails every check.
Without the file: "python" (root ., src, tests) and "frontend" (TypeScript,
root frontend, src) as `stack` names them, else each whose src folder exists.
"""

import json
import re
import sys
import tomllib
from collections.abc import Callable
from dataclasses import dataclass
from functools import cache
from itertools import combinations, product
from pathlib import Path, PurePosixPath

PYTHON = "python"
TYPESCRIPT = "typescript"
MANIFESTS = {PYTHON: "pyproject.toml", TYPESCRIPT: "package.json"}


@dataclass(frozen=True)
class Part:
    name: str
    lang: str
    root: Path
    src: tuple[str, ...]
    tests: tuple[str, ...] = ()
    install: Path | None = None

    @property
    def install_unit(self) -> Path:
        """The folder with the lock file: the root, unless the part names another."""
        return self.root if self.install is None else self.install

    @property
    def source_dirs(self) -> list[Path]:
        return [self.root / folder for folder in self.src]

    @property
    def test_dirs(self) -> list[Path]:
        return [self.root / folder for folder in self.tests]

    @property
    def code_dirs(self) -> list[Path]:
        return [*self.source_dirs, *self.test_dirs]

    def in_source(self, path: str) -> bool:
        return any(path.startswith(f"{folder.as_posix()}/") for folder in self.source_dirs)

    @property
    def manifest(self) -> Path:
        return self.root / MANIFESTS[self.lang]

    @property
    def package_folders(self) -> tuple[Path, Path]:
        """Where its packages are installed: its own node_modules, else its install unit's."""
        return (self.root / "node_modules", self.install_unit / "node_modules")

    def installed(self, package: str) -> Path:
        """A package in the part's node_modules, else in its install unit's (hoisted)."""
        own, hoisted = (folder / package for folder in self.package_folders)
        return own if own.exists() else hoisted


PYTHON_PART = Part("python", PYTHON, Path(), ("src",), ("tests",))
FRONTEND_PART = Part("frontend", TYPESCRIPT, Path("frontend"), ("src",))
DEFAULT_PARTS = (PYTHON_PART, FRONTEND_PART)
STACK_PARTS = {
    "python": (PYTHON_PART,),
    "frontend": (FRONTEND_PART,),
    "beides": DEFAULT_PARTS,
    "offen": (),
}
LAYOUT_FILE = Path("docs/layout.toml")
REQUIRED_KEYS = ("name", "lang", "root", "src")
PART_KEYS = (*REQUIRED_KEYS, "tests", "install")
ANSWERS_FILE = Path(".copier-answers.yml")
DEPLOY_WITH_DEFAULT_LAYOUT_ONLY = "single-vm"


class LayoutError(ValueError):
    """The parts cannot be read: the layout file or the answers file breaks a rule."""


def declared() -> bool:
    """Whether docs/layout.toml declares the parts, rather than the default rule."""
    return LAYOUT_FILE.is_file()


@cache
def parts() -> tuple[Part, ...]:
    if declared():
        return layout_parts(LAYOUT_FILE.read_text(encoding="utf-8"))
    return default_parts()


def layout_parts(text: str) -> tuple[Part, ...]:
    """The parts a layout file declares, checked against its schema, the stack and deployment."""
    found = declared_parts(text)
    check_stack_languages(found)
    check_deploy(found)
    return found


def layout_error(problem: str) -> LayoutError:
    return LayoutError(f"{LAYOUT_FILE}: {problem}")


def declared_parts(text: str) -> tuple[Part, ...]:
    listed = tuple(
        PartTable(table, number).part() for number, table in enumerate(part_tables(text), 1)
    )
    check_names(listed)
    check_overlaps(listed)
    return listed


def part_tables(text: str) -> list[dict]:
    try:
        document = tomllib.loads(text)
    except tomllib.TOMLDecodeError as error:
        raise layout_error(f"not valid TOML: {error}") from error
    unknown = unknown_key(document, ("part",))
    if unknown:
        raise layout_error(f"unknown key {unknown!r} (only [[part]] tables)")
    tables = document.get("part", [])
    if not isinstance(tables, list) or not all(isinstance(table, dict) for table in tables):
        raise layout_error("part must be a list of [[part]] tables")
    return tables


def unknown_key(table: dict, known: tuple[str, ...]) -> str | None:
    return min(set(table) - set(known), default=None)


@dataclass(frozen=True)
class PartTable:
    """One [[part]] table of the layout file; each error names the part."""

    values: dict
    number: int

    @property
    def label(self) -> str:
        name = self.values.get("name")
        return f"part {name!r}" if isinstance(name, str) and name else f"part {self.number}"

    def problem(self, problem: str) -> LayoutError:
        return layout_error(f"{self.label}: {problem}")

    def part(self) -> Part:
        self.check_keys()
        part = Part(
            name=self.text("name"),
            lang=self.lang(),
            root=self.folder("root"),
            src=self.source_folders(),
            tests=self.folders("tests"),
            install=self.folder("install") if "install" in self.values else None,
        )
        self.check_install(part)
        return part

    def check_keys(self) -> None:
        unknown = unknown_key(self.values, PART_KEYS)
        if unknown:
            raise self.problem(f"unknown key {unknown!r} (known: {', '.join(PART_KEYS)})")
        missing = [key for key in REQUIRED_KEYS if key not in self.values]
        if missing:
            raise self.problem(f"missing key {missing[0]!r}")

    def check_install(self, part: Part) -> None:
        if part.lang == PYTHON and part.install_unit != part.root:
            raise self.problem("install must equal root for a python part (one uv.lock per part)")

    def text(self, key: str) -> str:
        value = self.values[key]
        if not isinstance(value, str) or not value:
            raise self.problem(f"{key} must be a non-empty string")
        return value

    def lang(self) -> str:
        lang = self.text("lang")
        if lang not in MANIFESTS:
            raise self.problem(f"lang {lang!r} is not one of {', '.join(sorted(MANIFESTS))}")
        return lang

    def folder(self, key: str) -> Path:
        return self.relative_folder(key, self.text(key))

    def source_folders(self) -> tuple[str, ...]:
        src = self.folders("src")
        if not src:
            raise self.problem("src must list at least one folder")
        return src

    def folders(self, key: str) -> tuple[str, ...]:
        value = self.values.get(key, [])
        if not isinstance(value, list) or not all(isinstance(item, str) and item for item in value):
            raise self.problem(f"{key} must be a list of non-empty strings")
        return tuple(self.relative_folder(key, item).as_posix() for item in value)

    def relative_folder(self, key: str, value: str) -> Path:
        folder = PurePosixPath(value)
        if folder.is_absolute() or ".." in folder.parts:
            raise self.problem(f"{key} must name a relative folder without '..', not {value!r}")
        return Path(folder)


def check_names(listed: tuple[Part, ...]) -> None:
    names = [part.name for part in listed]
    for name in names:
        if names.count(name) > 1:
            raise layout_error(f"two parts are named {name!r}")


def check_overlaps(listed: tuple[Part, ...]) -> None:
    for first, second in combinations(listed, 2):
        overlap = shared_folder(first, second)
        if overlap:
            raise layout_error(f"parts {first.name!r} and {second.name!r} overlap: {overlap}")


def shared_folder(first: Part, second: Part) -> str | None:
    """A folder both parts claim: the same root, or nested source or test folders."""
    if first.root == second.root:
        return f"both have the root {first.root.as_posix()}"
    for mine, theirs in product(first.code_dirs, second.code_dirs):
        if mine.is_relative_to(theirs) or theirs.is_relative_to(mine):
            return f"{mine.as_posix()} and {theirs.as_posix()}"
    return None


def check_stack_languages(listed: tuple[Part, ...]) -> None:
    stack = answer("stack")
    if stack is None:
        return
    missing = parts_of_missing_languages(listed, stack_parts(stack))
    if missing:
        needed = " and a ".join(part.lang for part in missing)
        tables = "\n".join(part_table(part) for part in missing)
        raise layout_error(f"stack {stack!r} needs a {needed} part; add these lines:\n\n{tables}")


def parts_of_missing_languages(listed: tuple[Part, ...], wanted: tuple[Part, ...]) -> list[Part]:
    return [part for part in wanted if part.lang not in languages(listed)]


def languages(found: tuple[Part, ...]) -> set[str]:
    return {part.lang for part in found}


def part_table(part: Part) -> str:
    """The part as a [[part]] table of the layout file."""
    lines = ["[[part]]", f'name = "{part.name}"', f'lang = "{part.lang}"']
    lines += [f'root = "{part.root.as_posix()}"', f"src = {json.dumps(list(part.src))}"]
    if part.tests:
        lines.append(f"tests = {json.dumps(list(part.tests))}")
    return "\n".join(lines) + "\n"


def check_deploy(listed: tuple[Part, ...]) -> None:
    deploy = answer("deploy")
    if deploy != DEPLOY_WITH_DEFAULT_LAYOUT_ONLY:
        return
    default = default_parts()
    if not same_layout(listed, default):
        raise layout_error(
            f"deploy={deploy} supports only the default layout ({part_names(default)});"
            " declare exactly those parts or set deploy=none"
        )


def same_layout(first: tuple[Part, ...], second: tuple[Part, ...]) -> bool:
    return {placement(part) for part in first} == {placement(part) for part in second}


def placement(part: Part) -> tuple:
    """Where a part lives, with install spelled out: the same whether named or defaulted."""
    return (part.name, part.lang, part.root, part.src, part.tests, part.install_unit)


def part_names(found: tuple[Part, ...]) -> str:
    return ", ".join(part.name for part in found) or "no part"


def default_parts() -> tuple[Part, ...]:
    stack = answer("stack")
    if stack is None:
        return present_parts()
    return stack_parts(stack)


def answer(question: str) -> str | None:
    """What Copier was given for a question, from its answers file (YAML, one key per line)."""
    if not ANSWERS_FILE.is_file():
        return None
    line = re.compile(rf"""^{question}:\s*(['"]?)([\w-]+)\1\s*$""", re.MULTILINE)
    found = line.search(ANSWERS_FILE.read_text(encoding="utf-8"))
    return found[2] if found else None


def stack_parts(stack: str) -> tuple[Part, ...]:
    if stack not in STACK_PARTS:
        raise LayoutError(
            f"{ANSWERS_FILE}: unknown stack {stack!r} (known: {', '.join(STACK_PARTS)})"
        )
    return STACK_PARTS[stack]


def present_parts() -> tuple[Part, ...]:
    return tuple(part for part in DEFAULT_PARTS if all(map(Path.is_dir, part.source_dirs)))


def parts_in(lang: str) -> list[Part]:
    return [part for part in parts() if part.lang == lang]


def code_dirs() -> list[Path]:
    """The source and test folders of all parts, in part order."""
    return [folder for part in parts() for folder in part.code_dirs]


ListingRow = tuple[str, str, str]


def row(part: Part) -> ListingRow:
    return (part.name, part.lang, part.root.as_posix())


def roots() -> list[ListingRow]:
    return [row(part) for part in parts()]


def install_units() -> list[ListingRow]:
    """Each folder with a lock file once, named after the first part installed there."""
    first_parts: dict[tuple[str, Path], Part] = {}
    for part in parts():
        first_parts.setdefault((part.lang, part.install_unit), part)
    return [(part.name, part.lang, part.install_unit.as_posix()) for part in first_parts.values()]


def script_linter() -> list[ListingRow]:
    python = parts_in(PYTHON)
    if any(part.root == Path() for part in python):
        return []
    return [row(part) for part in python[:1]]


def stack_gaps() -> list[ListingRow]:
    """Copier sets up the sandbox from `stack`; the wider stack has every language of the parts."""
    stack, found = answer("stack"), languages(parts())
    if stack is None:
        return []
    wider = next(name for name, wanted in STACK_PARTS.items() if languages(wanted) == found)
    return [(stack, lang, wider) for lang in sorted(found - languages(stack_parts(stack)))]


LISTINGS = {
    "--roots": roots,
    "--install-units": install_units,
    "--script-linter": script_linter,
    "--stack-gaps": stack_gaps,
}


def print_rows(rows: list[ListingRow]) -> None:
    for listed_row in rows:
        print("\t".join(listed_row))


def report_layout_errors(main: Callable[[list[str]], int], argv: list[str]) -> int:
    """Runs a script's main; a LayoutError ends it with one ERROR line and exit code 2."""
    try:
        return main(argv)
    except LayoutError as error:
        sys.stderr.write(f"ERROR: {error}\n")
        return 2


def main(argv: list[str]) -> int:
    if len(argv) != 1 or argv[0] not in LISTINGS:
        sys.stderr.write(f"usage: layout.py {' | '.join(LISTINGS)}\n")
        return 2
    print_rows(LISTINGS[argv[0]]())
    return 0


if __name__ == "__main__":
    sys.exit(report_layout_errors(main, sys.argv[1:]))
