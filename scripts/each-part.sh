#!/usr/bin/env bash
# Runs a recipe once per part of one language (scripts/layout.py), so the
# justfile and CI never name a part's folder. Stops at the first red part,
# and a declared part the checks cannot read (scripts/readable.py) is red.
# Without a part in the language it says so in one line and runs nothing.
# usage: scripts/each-part.sh <lang> <recipe>   runs `just <recipe> <name> <root>`
#        scripts/each-part.sh --install-units <lang> <recipe>   runs it once per
#        install unit instead (the folder with the lock file): `just <recipe> <name> <folder>`
#        scripts/each-part.sh --script-linter <lang> <recipe>   runs it for the part whose
#        Ruff lints scripts/ when no Python part has the repo root
#        scripts/each-part.sh <lang>   the CI gate: silent with a part in it; without one the
#        line on stderr and none=true on stdout; when the parts cannot be read, exit code 2
set -euo pipefail
cd "$(dirname "$0")/.."

listing=--roots
if [[ "${1:-}" == --* ]]; then listing="$1" && shift; fi
lang="$1" recipe="${2:-}"

rows_in_lang() { python3 scripts/layout.py "$1" | awk -F '\t' -v lang="$lang" '$2 == lang'; } # <listing>

# Copier renders the sandbox (Python, editor extensions, firewall packages) and the repo
# checks' setup from `stack`: a part in a language it leaves out gets one line naming the update.
note_missing_toolchain() {
  local stack wider
  read -r stack _ wider < <(rows_in_lang --stack-gaps) || return 0
  echo "note: docs/layout.toml declares a $lang part, but stack: $stack in .copier-answers.yml leaves $lang out of the sandbox and the repo checks' setup; run \`copier update --trust --defaults --data stack=$wider\` on the host, then rebuild the container" >&2
}

rows="$(rows_in_lang "$listing")"
if [ -z "$rows" ]; then
  [ -n "$recipe" ] || { echo "no $lang part (docs/layout.toml): the job skips its remaining steps" >&2 && echo none=true && exit 0; }
  # --script-linter lists none also when a Python part at the root lints scripts/ itself
  [ "$listing" = --script-linter ] || echo "no $lang part (docs/layout.toml): nothing to run for $recipe"
  exit 0
fi
[ "$listing" = --script-linter ] || note_missing_toolchain
[ -n "$recipe" ] || exit 0
while IFS=$'\t' read -r name _ folder <&3; do
  [ "$listing" != --roots ] || python3 scripts/readable.py "$name"
  just "$recipe" "$name" "$folder"
done 3<<< "$rows"
