#!/usr/bin/env bash
# Creates the remote repo and pushes the first commit. Run once, on the host
# (not in the sandbox): it uses your own git credentials.
set -euo pipefail
cd "$(dirname "$0")/.."

host="github.com"
path="MProbs47/localrec"

if [[ ! -d .git ]]; then
  git init -q -b main
fi

# Commit identity for this repo only. It is stored in .git/config, so it also
# holds inside the sandbox, where the ticket loop commits.
if [[ -z $(git config user.name) || -z $(git config user.email) ]]; then
  echo "ERROR: git does not know who you are. Run once:" >&2
  echo '  git config --global user.name "First Last"' >&2
  echo '  git config --global user.email "address@example.org"' >&2
  exit 1
fi
echo "Commits in this repo: $(git config user.name) <$(git config user.email)>"
git add -A
if ! git diff --cached --quiet; then
  git commit -q -m "Initial commit from project template"
fi

# Needs the GitHub CLI, logged in.
gh repo create "${path}" --private --source . --remote origin --push

# gh only attaches labels that exist; the ticket loop creates its own.
while IFS=: read -r name color; do
  gh label create "$name" --color "$color" --force --repo "${path}" > /dev/null
done << 'LABELS'
needs-triage:fbca04
needs-info:d4c5f9
ready-for-agent:1d76db
ready-for-human:5319e7
wontfix:ffffff
LABELS
echo "Labels created."

# Merge commits keep the per-ticket commits; the merged branch is deleted.
gh repo edit "${path}" --enable-merge-commit --enable-squash-merge=false \
  --enable-rebase-merge=false --delete-branch-on-merge > /dev/null
echo "Merge settings: merge commit only, branch deleted after merge."

echo "On a free GitHub plan the main branch of a private repo cannot be protected."
echo "The ticket loop never pushes to main and stops when main moves during a run;"
echo "it opens a pull request at the end of each run; merge it once CI is green."

echo "Done: https://${host}/${path}"
