#!/usr/bin/env bash
# Stores this project's access token for the tracker CLI (glab or gh) and the
# ticket loop, in a Docker volume of this project's container, not in the
# repository. Run inside the sandbox.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

dir="${HOME}/.sandbox"
file="${dir}/token"
mkdir -p "$dir"
chmod 700 "$dir"

origin_url="$(git remote get-url origin)"
host_and_path="$(sed -E 's#^(ssh://)?git@##; s#^https?://([^@/]*@)?##; s#\.git$##; s#:#/#' <<< "$origin_url")"
host="${host_and_path%%/*}"
path="${host_and_path#*/}"

if [ "$host" = "github.com" ]; then
  cat << 'EOF'
Create a token that reaches this one repo and nothing else:
GitHub: Settings > Developer settings > Personal access tokens > Fine-grained
tokens > Generate new token. Repository access "Only select repositories":
this repo. Permissions: Contents, Issues and Pull requests read and write,
Metadata read. Set an expiry date.
EOF
else
  cat << 'EOF'
Create a token that reaches this one repo and nothing else:
GitLab: project > Settings > Access tokens > Add new token. Role Developer,
scopes "api" and "write_repository", with an expiry date. Developer cannot
push to a protected main branch; that is intended.
EOF
fi

read -rsp "Access token for this repo (input stays hidden): " token
echo
[ -n "$token" ] || {
  echo "ERROR: empty input, nothing stored." >&2
  exit 1
}

if [ "$host" = "github.com" ]; then
  check=(--header "Authorization: Bearer ${token}" --header "Accept: application/vnd.github+json"
    "https://api.github.com/repos/${path}")
else
  check=(--header "PRIVATE-TOKEN: ${token}" "https://${host}/api/v4/projects/${path//\//%2F}")
fi
if ! curl -fsS --max-time 20 "${check[@]}" > /dev/null; then
  echo "ERROR: ${host} rejected the token for ${path}; nothing stored." >&2
  exit 1
fi

(umask 077 && printf '%s' "$token" > "$file")
echo "Token works for ${path} and is stored."
