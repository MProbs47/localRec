#!/usr/bin/env bash
# Vendors third-party skills at pinned commits into <plugin-dir>, its only argument.
# Bumping a commit or adding a skill is a template change.
set -euo pipefail

plugin="$1"
mkdir -p "$plugin/skills" "$plugin/licenses"

# fetch <github-repo> <commit>: shallow checkout into $src, license copied
fetch() {
  src=$(mktemp -d)
  git -C "$src" init -q
  git -C "$src" fetch -q --depth 1 "https://github.com/$1.git" "$2"
  git -C "$src" checkout -q FETCH_HEAD
  for license in "$src"/LICENSE*; do
    if [[ -e $license ]]; then
      cp "$license" "$plugin/licenses/${1//\//-}-$(basename "$license")"
    fi
  done
}

# copy <dir-in-repo> <name>...
copy() {
  local from="$1"
  shift
  for name in "$@"; do
    cp -r "$src/$from/$name" "$plugin/skills/"
  done
}

# Matt Pocock: grill, spec, tickets, TDD, review, diagnosis
fetch mattpocock/skills 5beb35b040e3de97e54fa9e386d7e42d15c295c2
copy skills/productivity grill-me grilling writing-for-agents
copy skills/engineering domain-modeling to-spec grill-with-docs to-tickets tdd \
  code-review triage diagnosing-bugs improve-codebase-architecture codebase-design research \
  setup-matt-pocock-skills
rm -rf "$src"

# Ponytail: lean-code skills only; the plugin's hooks stay out
fetch DietrichGebert/ponytail 09c434ab73ca43761c5d8b0c5d341926c2fba710
copy skills ponytail ponytail-review ponytail-audit ponytail-debt
rm -rf "$src"
