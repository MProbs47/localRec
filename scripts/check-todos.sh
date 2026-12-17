#!/usr/bin/env bash
# Fails when a to-do marker lacks a ticket reference like #12 on the same line.
# Scope: tracked files (before the first commit: all files not ignored by
# .gitignore), excluding Markdown.
set -euo pipefail
cd "$(dirname "$0")/.."

# Pattern is split so this file does not match itself.
marker='\b(TO''DO|FIX''ME|XX''X|HA''CK)\b'

if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  search=(git grep -nIE "$marker" -- . ':!:*.md')
else
  search=(git grep --no-index --exclude-standard -nIE "$marker" -- . ':!:*.md')
fi

# git grep: 0 = matches, 1 = no match, anything else = the search itself failed
status=0
matches=$("${search[@]}") || status=$?
if [[ $status -gt 1 ]]; then
  echo "ERROR: the marker search failed (git grep exit $status); nothing was checked." >&2
  exit 1
fi

open=$(grep -vE '#[0-9]+' <<< "$matches" || true)
if [[ -n $open ]]; then
  echo "$open"
  echo "Open markers without a ticket reference (e.g. #12) found." >&2
  exit 1
fi
echo "todos ok"
