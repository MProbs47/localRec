# One entry point for people, agents and CI. `just check` means the same everywhere.
# Recipes ending in -part take a part's name and root, those ending in -unit an install unit's name and
# folder (the folder with the lock file); scripts/each-part.sh runs them per part or per install unit.
set shell := ["bash", "-euo", "pipefail", "-c"]

python := "python3"

default:
    @just --list

# Install the locked dependencies
setup: setup-python setup-frontend

# All checks; must be green before a merge
check: check-python check-frontend check-repo

# Python parts: install the locked dependencies
setup-python:
    ./scripts/each-part.sh --install-units python setup-python-unit

[private, working-directory(folder)]
setup-python-unit name folder:
    uv sync --locked

# Python parts: format, lint with size and complexity limits, types, dead code, tests; and scripts/
check-python:
    ./scripts/each-part.sh python check-python-part
    ./scripts/each-part.sh --script-linter python check-python-scripts

[private, working-directory(root)]
check-python-part name root:
    uv run --locked ruff format --check .
    uv run --locked ruff check .
    uv run --locked mypy
    uv run --locked vulture
    uv run --locked pytest

# Python parts: known vulnerabilities in dependencies
audit-python:
    ./scripts/each-part.sh --install-units python audit-python-unit

[private, working-directory(folder)]
audit-python-unit name folder:
    uv audit --locked

# Python parts: software bill of materials, sbom-<part>.cdx.json at the repo root
sbom-python:
    ./scripts/each-part.sh --install-units python sbom-python-unit

[private]
sbom-python-unit name folder:
    cd {{ folder }} && uv export --frozen --format requirements-txt --no-emit-project --quiet \
      | uvx --exclude-newer "7 days" --from cyclonedx-bom==9.0.2 \
        cyclonedx-py requirements --pyproject pyproject.toml -o "$OLDPWD/sbom-{{ name }}.cdx.json" -

# scripts/ with the Ruff and settings of a Python part, when no Python part has the repo root
[private]
check-python-scripts name root:
    uv run --locked --project {{ root }} ruff format --check --config {{ root }}/pyproject.toml scripts
    uv run --locked --project {{ root }} ruff check --config {{ root }}/pyproject.toml scripts

[private, working-directory(root)]
fix-python-part name root:
    uv run ruff format .
    uv run ruff check --fix .

# Frontend parts: install the locked dependencies, once per npm workspace
setup-frontend:
    ./scripts/each-part.sh --install-units typescript setup-frontend-unit

[private]
setup-frontend-unit name folder:
    npm --prefix {{ folder }} ci

# Frontend parts: format, lint with size and complexity limits, types, tests, dead code
check-frontend:
    ./scripts/each-part.sh typescript check-frontend-part

[private]
check-frontend-part name root:
    npm --prefix {{ root }} run check

# Frontend parts: known vulnerabilities in dependencies, once per npm workspace
audit-frontend:
    ./scripts/each-part.sh --install-units typescript audit-frontend-unit

[private]
audit-frontend-unit name folder:
    npm --prefix {{ folder }} audit --audit-level=high

# Frontend parts: software bill of materials per npm workspace, sbom-<first part>.cdx.json at the repo root
sbom-frontend:
    ./scripts/each-part.sh --install-units typescript sbom-frontend-unit

[private]
sbom-frontend-unit name folder:
    cd {{ folder }} && npx --yes @cyclonedx/cyclonedx-npm@7.0.1 --package-lock-only \
      --output-format JSON --output-file "$OLDPWD/sbom-{{ name }}.cdx.json"

[private]
fix-frontend-part name root:
    npm --prefix {{ root }} run fix

# Whole repo: to-do markers need a ticket, file length and comment share, at most 5 % duplicated code,
# no import between building blocks that docs/architecture.toml does not allow, tool configs that cover
# every source folder of a part and an .npmrc with the supply-chain settings per npm install unit
check-repo:
    ./scripts/check-todos.sh
    {{ python }} scripts/check-architecture.py
    {{ python }} scripts/check-tool-configs.py
    ./scripts/with-code-dirs.py check-code

# File length, comment share and at most 5 % duplicated code in the parts' source and test folders;
# without a part only the documents' length (jscpd would search the whole repo)
[private]
check-code *folders:
    {{ python }} scripts/check-shape.py {{ folders }}
    {{ if folders == "" { "echo 'no part: no duplicated code to look for'" } else { "npx --yes jscpd@5.4.3 --threshold 5 --min-lines 10 --no-tips " + folders } }}

# Slow checks: tests that need a real service (not part of check). The ticket loop runs them once
# per branch before the pull request. Exit code 77 means "could not run" (no stack, no key);
# both halves run, and red beats "not run", which beats green.
check-slow:
    ./scripts/check-slow.sh

# Mutation testing of the code changed since <base>: the changes no fast test would notice, as JSON
# (not part of check). The ticket loop runs it once per branch and has a reviewer judge the result.
check-mutation base:
    {{ python }} scripts/mutation.py {{ base }}

# Known vulnerabilities in dependencies (result changes over time, so not part of check)
audit: audit-python audit-frontend

# Software bill of materials of the locked dependencies, CycloneDX JSON (CI keeps it as an artifact)
sbom: sbom-python sbom-frontend

# Code map for agents: signatures and project imports per file (just map [path ...])
map *paths:
    {{ python }} scripts/code-map.py map {{ paths }}

# Symbols changed since <base>, with their direct callers and callees
impact base:
    {{ python }} scripts/code-map.py impact {{ base }}

# Fix what can be fixed automatically
fix:
    ./scripts/each-part.sh python fix-python-part
    ./scripts/each-part.sh typescript fix-frontend-part

# Store this project's access token (run in the sandbox, once)
token:
    ./scripts/set-token.sh

# Work through the named tickets in this order, headlessly: just loop <branch> <issue-number> ...
loop +args:
    ./scripts/ticket-loop.sh {{ args }}

# Create the remote repo and push the first commit (run on the host, once)
bootstrap:
    ./scripts/bootstrap.sh
