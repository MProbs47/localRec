# shellcheck shell=bash
# Sourced by ticket-loop.sh: the issue tracker (GitLab or GitHub) and the pull
# request. Everything outside this file sees a ticket in one shape:
#   {"iid": 12, "title": "..", "description": "..", "state": "opened"|"closed", "labels": [".."]}

GITLAB_SHAPE='{iid, title, description: (.description // ""), state, labels}'
GITHUB_SHAPE='{iid: .number, title, description: (.body // ""),
  state: (if .state == "open" then "opened" else "closed" end), labels: [.labels[].name]}'

gitlab_api() { # <path> [curl options]
  local path="$1"
  shift
  curl -fsS --max-time 30 --header "PRIVATE-TOKEN: ${TRACKER_TOKEN}" "$@" "${API}/projects/${PROJECT_ENC}${path}"
}

github_api() { # <path> [curl options]
  local path="$1"
  shift
  curl -fsS --max-time 30 \
    --header "Authorization: Bearer ${TRACKER_TOKEN}" \
    --header "Accept: application/vnd.github+json" \
    --header "X-GitHub-Api-Version: 2022-11-28" \
    "$@" "${API}/repos/${PROJECT_PATH}${path}"
}

remote_git() {
  local user=oauth2
  [ "$TRACKER" = "github" ] && user=x-access-token
  # The helper runs later, in git's shell; the token must not be expanded here.
  # shellcheck disable=SC2016
  GIT_HELPER_USER="$user" git -c credential.helper= \
    -c credential.helper='!f() { echo "username=${GIT_HELPER_USER}"; echo "password=${TRACKER_TOKEN}"; }; f' "$@"
}

tracker_issue() { # <iid>
  case "$TRACKER" in
    gitlab) gitlab_api "/issues/$1" | jq -c "$GITLAB_SHAPE" ;;
    github) github_api "/issues/$1" | jq -c "$GITHUB_SHAPE" ;;
  esac
}

# Blockers recorded as native links, where the platform or plan has them.
tracker_native_blockers() { # <iid>
  case "$TRACKER" in
    gitlab) gitlab_api "/issues/$1/links" | jq -r '.[] | select(.link_type == "is_blocked_by") | .iid' ;;
    github) github_api "/issues/$1/dependencies/blocked_by" | jq -r '.[].number' ;;
  esac
}

# The human comments on a ticket (owner decisions made after it was
# written). System notes and this script's own notes are noise.
tracker_comments() { # <iid>
  case "$TRACKER" in
    gitlab)
      gitlab_api "/issues/$1/notes?sort=asc&per_page=100" |
        jq -r '.[] | select(.system | not) | select(.body | startswith("Ticket-Loop:") | not)
               | "\n\n--- Comment by \(.author.username), \(.created_at) ---\n\(.body)"'
      ;;
    github)
      github_api "/issues/$1/comments?per_page=100" |
        jq -r '.[] | select(.body | startswith("Ticket-Loop:") | not)
               | "\n\n--- Comment by \(.user.login), \(.created_at) ---\n\(.body)"'
      ;;
  esac
}

set_labels() { # <iid> <label to add> <labels to remove, comma separated>
  local label
  case "$TRACKER" in
    gitlab)
      gitlab_api "/issues/$1" --request PUT --data-urlencode "add_labels=$2" --data-urlencode "remove_labels=$3" > /dev/null ||
        echo "  warning: could not update labels on #$1"
      ;;
    github)
      github_api "/issues/$1/labels" --request POST --data "$(jq -cn --arg l "$2" '{labels: [$l]}')" > /dev/null ||
        echo "  warning: could not add label '$2' to #$1"
      for label in ${3//,/ }; do
        # Removing a label the issue does not carry is not an error.
        github_api "/issues/$1/labels/${label}" --request DELETE > /dev/null 2>&1 || true
      done
      ;;
  esac
}

comment() { # <iid> <text>
  case "$TRACKER" in
    gitlab) gitlab_api "/issues/$1/notes" --request POST --data-urlencode "body=Ticket-Loop: $2" > /dev/null ;;
    github) github_api "/issues/$1/comments" --request POST --data "$(jq -cn --arg b "Ticket-Loop: $2" '{body: $b}')" > /dev/null ;;
  esac || echo "  warning: could not comment on #$1"
}

# Open issues that carry <label>, as "<number><TAB><title>" lines.
tracker_open_titles() { # <label>
  case "$TRACKER" in
    gitlab) gitlab_api "/issues?state=opened&labels=$1&per_page=100" | jq -r '.[] | "\(.iid)\t\(.title)"' ;;
    github)
      github_api "/issues?state=open&labels=$1&per_page=100" |
        jq -r '.[] | select(has("pull_request") | not) | "\(.number)\t\(.title)"'
      ;;
  esac
}

tracker_create_issue() { # <title> <text> <label>; prints the number
  case "$TRACKER" in
    gitlab)
      gitlab_api "/issues" --request POST --data-urlencode "title=$1" --data-urlencode "description=$2" \
        --data-urlencode "labels=$3" | jq -r '.iid'
      ;;
    github)
      github_api "/issues" --request POST \
        --data "$(jq -cn --arg t "$1" --arg b "$2" --arg l "$3" '{title: $t, body: $b, labels: [$l]}')" | jq -r '.number'
      ;;
  esac
}

# Something the loop found and must not decide itself becomes an issue
# labelled LABEL_TRIAGE, never LABEL_READY: the owner decides what follows.
# An open issue with the same title gets a comment instead of a twin.
# Prints the issue number; returns 1 when the tracker refused.
triage_issue() { # <title> <text>
  local number
  number="$(tracker_open_titles "$LABEL_TRIAGE" 2> /dev/null | awk -F '\t' -v title="$1" '$2 == title { print $1; exit }' || true)"
  if [ -n "$number" ]; then
    comment "$number" "found again on \`${BRANCH_NAME}\`."$'\n\n'"$2"
  else
    number="$(tracker_create_issue "$1" "$2" "$LABEL_TRIAGE" 2> /dev/null || true)"
  fi
  [[ $number =~ ^[0-9]+$ ]] && echo "$number"
}

# GitHub only attaches labels that exist; GitLab creates them on first use.
ensure_labels() {
  local spec
  [ "$TRACKER" = "github" ] || return 0
  for spec in "${LABEL_DONE}:0e8a16" "${LABEL_FAILED}:d93f0b" "${LABEL_REJECTED}:e99695" "${LABEL_TRIAGE}:fbca04"; do
    github_api "/labels" --request POST \
      --data "$(jq -cn --arg n "${spec%%:*}" --arg c "${spec##*:}" '{name: $n, color: $c}')" > /dev/null 2>&1 || true
  done
}

# Issue numbers named as blockers in the description: a "Blocked by" heading
# (up to the next heading) or a line starting with "Blocked by:".
text_blockers() {
  awk '
    /^#+[[:space:]]*[Bb]locked by/ { section = 1; next }
    /^#+[[:space:]]/               { section = 0 }
    section || /^[Bb]locked by:/   { print }
  ' | grep -oE '#[0-9]+' | tr -d '#' || true
}

# Blockers of <iid> that are neither closed nor done on this branch. Done
# means labelled LABEL_DONE with a commit "... (#<blocker>)" in the history of
# HEAD: a blocker finished on another, unmerged branch is not here yet.
# Sources: native links and the description text. A blocker that cannot be
# read counts as open.
open_blockers() { # <iid> <description>
  local iid="$1" description="$2" native candidates blocker info open=""
  native="$(tracker_native_blockers "$iid" 2> /dev/null || true)"
  candidates="$(printf '%s\n%s\n' "$native" "$(text_blockers <<< "$description")" | grep -E '^[0-9]+$' | sort -un || true)"
  for blocker in $candidates; do
    [ "$blocker" = "$iid" ] && continue
    info="$(tracker_issue "$blocker" 2> /dev/null || echo '{}')"
    if jq -e '.state == "closed"' > /dev/null <<< "$info"; then
      continue
    fi
    if ! jq -e --arg l "$LABEL_DONE" '(.labels // []) | index($l) != null' > /dev/null <<< "$info"; then
      open="${open}#${blocker} "
    elif [ -z "$(git log -1 --format=%h -E --grep="\(#${blocker}\)\$" HEAD)" ]; then
      open="${open}#${blocker} (done on another branch) "
    fi
  done
  echo "$open"
}

# The ticket as the orchestrator and the reviewers see it: description,
# comments and, when a "## Parent" section names one, the parent spec: an
# issue (to-spec publishes specs as issues; to-tickets links them as the
# parent) or a file under docs/specs/.
issue_text() { # <iid> <description>
  printf '%s%s%s' "$2" "$(tracker_comments "$1")" "$(parent_spec "$2")"
}

parent_spec() { # <description>
  local section ref parent file
  section="$(awk '/^##[[:space:]]+Parent/ { inside = 1; next } /^## / { inside = 0 } inside' <<< "$1")"
  ref="$(grep -oE '(#|/issues/)[0-9]+' <<< "$section" | head -1 | grep -oE '[0-9]+' || true)"
  if [ -z "$ref" ]; then
    file="$(grep -oE 'docs/specs/[A-Za-z0-9._/-]+\.md' <<< "$section" | head -1 || true)"
    case "$file" in "" | *..*) return 0 ;; esac
    [ -f "$file" ] || {
      printf '\n\n## Parent spec %s\n\n(could not be read)\n' "$file"
      return 0
    }
    printf '\n\n## Parent spec %s\n\n%s\n' "$file" "$(head -c 20000 "$file")"
    return 0
  fi
  parent="$(tracker_issue "$ref" 2> /dev/null)" || {
    printf '\n\n## Parent spec #%s\n\n(could not be read)\n' "$ref"
    return 0
  }
  printf '\n\n## Parent spec #%s: %s\n\n%s\n' "$ref" "$(jq -r '.title' <<< "$parent")" \
    "$(jq -r '.description // ""' <<< "$parent" | head -c 20000)"
}

remote_sha() { # <branch>; empty while it does not exist
  remote_git ls-remote "$PUSH_URL" "refs/heads/$1" | cut -f1
}

# The title says so while the slow checks are red or did not run, or while
# code written after the tickets has review findings or no review. Marks
# from an earlier run are replaced.
marked_title() { # <title>
  printf '%s%s%s' "$SLOW_MARK" "$MUTATION_MARK" "$(sed -E 's/^(\[(slow checks|mutation tests) [a-z ]+\] )+//' <<< "$1")"
}

# The open pull request (GitHub) or merge request (GitLab) of the branch, as
# {id, url, title, body}; empty when there is none.
open_request() {
  case "$TRACKER" in
    gitlab)
      gitlab_api "/merge_requests" --get --data "state=opened" --data-urlencode "source_branch=${BRANCH_NAME}" |
        jq -c '.[0] // empty | {id: .iid, url: .web_url, title, body: (.description // "")}'
      ;;
    github)
      github_api "/pulls?state=open&head=${PROJECT_PATH%%/*}:${BRANCH_NAME}" |
        jq -c '.[0] // empty | {id: .number, url: .html_url, title, body: (.body // "")}'
      ;;
  esac
}

update_request() { # <id> <title> <body>
  case "$TRACKER" in
    gitlab) gitlab_api "/merge_requests/$1" --request PUT --data-urlencode "title=$2" --data-urlencode "description=$3" ;;
    github) github_api "/pulls/$1" -X PATCH --data "$(jq -cn --arg t "$2" --arg b "$3" '{title: $t, body: $b}')" ;;
  esac
}

# The source branch is removed on merge on both platforms (bootstrap sets it
# on GitHub): the next piece of work starts on a new branch.
create_request() { # <title> <body>; prints the address
  case "$TRACKER" in
    gitlab)
      gitlab_api "/merge_requests" --request POST --data-urlencode "source_branch=${BRANCH_NAME}" \
        --data-urlencode "target_branch=${BASE_BRANCH}" --data-urlencode "title=$1" \
        --data-urlencode "description=$2" --data "remove_source_branch=true" | jq -r '.web_url'
      ;;
    github)
      github_api "/pulls" -X POST --data "$(jq -cn --arg t "$1" --arg h "$BRANCH_NAME" --arg b "$BASE_BRANCH" \
        --arg body "$2" '{title: $t, head: $h, base: $b, body: $body}')" | jq -r '.html_url'
      ;;
  esac
}

# Opens the pull request for the branch, or adds this run to the open one.
# The text is built from facts (tickets, verdicts, results), not by a model.
open_pull_request() {
  local title text request url kind="pull request"
  [ -n "$DONE_TICKETS" ] || return 0
  [ "$TRACKER" = "github" ] || kind="merge request"
  title="$(sed -n '1s/^- Closes #\([0-9]*\): \(.*\)\. Reviews:.*/\2 (#\1)/p' <<< "$DONE_TICKETS")"
  [ "$(grep -c . <<< "$DONE_TICKETS")" -eq 1 ] || title="${BRANCH_NAME}: $(grep -o '#[0-9]*' <<< "$DONE_TICKETS" | paste -sd ' ')"
  text="$DONE_TICKETS"
  [ -z "$SLOW_STATE" ] || text+="- Slow checks (\`just check-slow\`) after these tickets: ${SLOW_STATE}."$'\n'
  [ -z "$MUTATION_STATE" ] || text+="- Mutation testing (\`just check-mutation\`) after these tickets: ${MUTATION_STATE}."$'\n'
  [ -z "$MUTATION_NOTE" ] || text+=$'\n'"Judgement of the faults no fast test noticed:"$'\n\n'"${MUTATION_NOTE}"$'\n'
  text+="$PR_NOTES"
  request="$(open_request)" || request=""
  if [ -n "$request" ]; then
    url="$(jq -r '.url' <<< "$request")"
    if update_request "$(jq -r '.id' <<< "$request")" "$(marked_title "$(jq -r '.title' <<< "$request")")" \
      "$(jq -r '.body' <<< "$request")"$'\n'"$text" > /dev/null; then
      echo "${kind^} updated: ${url}"
    else
      echo "WARNING: could not update the ${kind} ${url}; add the tickets by hand."
    fi
    return 0
  fi
  if url="$(create_request "$(marked_title "$title")" \
    "Opened by the ticket loop. Gates and reviews per ticket are on the issues. Merge with a merge commit once CI is green."$'\n\n'"$text")"; then
    echo "${kind^} opened: ${url}"
  elif [ "$TRACKER" = "github" ]; then
    echo "WARNING: could not open a pull request (token needs 'Pull requests: Read and write')."
    echo "Open it by hand: https://github.com/${PROJECT_PATH}/pull/new/${BRANCH_NAME}"
  else
    echo "WARNING: could not open a merge request (the token needs the scope 'api' and the role Developer)."
    echo "Open it by hand: https://${HOST_NAME}/${PROJECT_PATH}/-/merge_requests/new?merge_request%5Bsource_branch%5D=${BRANCH_NAME}"
  fi
}
