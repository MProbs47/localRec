#!/bin/sh
# Secret scan that cannot pass silently: first proves that the scanner, with this
# repo's config, detects a planted fake token; only then scans the history.
# Guards against a scanner or config that loads no rules and reports "no leaks".
set -eu
cd "$(dirname "$0")/.."

config=.gitleaks.toml
scanner=${SECRET_SCANNER:-betterleaks} # betterleaks or gitleaks; same commands and config
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/clean" "$work/canary"

scan_dir() {
  "$scanner" dir --config "$config" --no-banner --redact --exit-code 1 "$1" >/dev/null 2>&1
}

# Control 1: a harmless file must pass. Catches a scanner that fails for any
# other reason (wrong flags, broken config), which would look like a finding.
echo "nothing secret here" > "$work/clean/readme.txt"
if ! scan_dir "$work/clean"; then
  echo "ERROR: $scanner fails on a harmless file; check its flags and $config." >&2
  exit 1
fi

# Control 2: a fake GitHub token, built at run time so it never sits in the
# repo, must be reported.
body=$(head -c 256 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 36)
printf 'token = "ghp_%s"\n' "$body" > "$work/canary/canary.txt"
if scan_dir "$work/canary"; then
  echo "ERROR: $scanner did not detect the planted canary token." >&2
  echo "The scanner or $config loads no working rules; a green scan would mean nothing." >&2
  exit 1
fi
echo "self-test passed - $scanner detects secrets"

"$scanner" git --config "$config" --no-banner --redact --exit-code 1 .
