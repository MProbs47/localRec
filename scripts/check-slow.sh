#!/usr/bin/env bash
# The slow checks (`just check-slow`). Both halves run; the worse result counts:
# red beats 77 ("not run"), which beats 0 (green). A slow test without its
# service never skips itself: pytest.exit(reason, returncode=77) in Python,
# `return notRun(reason)` (frontend/test-support/not-run.ts) in TypeScript.
# A declared part the checks cannot read is red and named (scripts/readable.py).
set -uo pipefail
cd "$(dirname "$0")/.." || exit

NOT_RUN=77
result=0

combine() { # <half> <exit code>
  case "$2" in
    0) echo "check-slow: $1 green" ;;
    "$NOT_RUN")
      echo "check-slow: $1 not run"
      [ "$result" -ne 0 ] || result="$NOT_RUN"
      ;;
    *)
      echo "check-slow: $1 red (exit code $2)"
      [ "$result" -ne 0 ] && [ "$result" -ne "$NOT_RUN" ] || result="$2"
      ;;
  esac
}

slow_python() { # <part> <root>
  local code=0
  (cd "$2" && uv run --locked pytest -m slow --no-cov) || code=$?
  [ "$code" -ne 5 ] || code=0 # no slow tests collected
  combine "$1" "$code"
}

slow_typescript() { # <part> <root>
  local marker code=0
  marker="$(mktemp)"
  SLOW_NOT_RUN_FILE="$marker" npm --prefix "$2" run check:slow || code=$?
  if [ "$code" -eq 0 ] && [ -s "$marker" ]; then
    sed "s/^/check-slow: $1 not run: /" "$marker"
    code="$NOT_RUN"
  fi
  rm -f "$marker"
  combine "$1" "$code"
}

readable() { # <part>: fails, and counts the part red, when the checks cannot read it
  local code=0
  python3 scripts/readable.py "$1" || code=$?
  [ "$code" -ne 0 ] || return 0
  combine "$1" "$code"
  return 1
}

roots="$(python3 scripts/layout.py --roots)" || exit 2
while IFS=$'\t' read -r part lang root <&3; do
  [ -z "$part" ] || readable "$part" || continue
  case "$lang" in
    python) slow_python "$part" "$root" ;;
    typescript) slow_typescript "$part" "$root" ;;
  esac
done 3<<< "$roots"

exit "$result"
