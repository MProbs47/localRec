#!/usr/bin/env bash
#
# ticket-loop.sh <branch> <issue-number> [issue-number ...]
#
# Works through the issues of this repo (GitLab or GitHub, from the origin
# remote) with headless Claude Code runs, one ticket after the other, all on
# one branch, and opens or extends its pull request. Run it in the sandbox.
# It builds exactly the issues named, in the order given: the owner decides
# what the loop works on (a spec issue, for one, is never named). An issue
# whose blockers are still open waits; the next one named goes first.
#
# Per ticket: the implement-ticket skill, the gates (no gate file changed,
# commit message rules, `just check`), three independent reviews and the
# orchestrator's decision on them. Green is pushed and labelled LABEL_DONE,
# red is reset and labelled LABEL_FAILED. After the last ticket: the slow
# checks and mutation testing, when the justfile has their recipes.
#
# Claude must not push; the token is within its reach, so that is a rule,
# not a lock: the loop stops when BASE_BRANCH or the work branch moves on
# the remote. Needs the token from `just token`, a logged-in `claude` and a
# git identity. Stop after the current ticket: touch "$STOP_FILE".

# shellcheck source-path=SCRIPTDIR
set -euo pipefail
LOOP_LIB="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/loop"

# ---------- Configuration (override through the environment) ----------
BASE_BRANCH="${BASE_BRANCH:-main}"
LABEL_READY="${LABEL_READY:-ready-for-agent}"
LABEL_DONE="${LABEL_DONE:-agent-done}"
LABEL_FAILED="${LABEL_FAILED:-agent-failed}"
LABEL_REJECTED="${LABEL_REJECTED:-findings-rejected}" # done, but no fix followed the review findings
LABEL_TRIAGE="${LABEL_TRIAGE:-needs-triage}" # issues the loop opens for the owner to decide on
MAX_TICKETS_PER_RUN="${MAX_TICKETS_PER_RUN:-20}"
MAX_TURNS="${MAX_TURNS:-150}"            # per Claude run
MAX_ROUNDS="${MAX_ROUNDS:-3}"            # Claude runs per ticket (1 + repairs)
WATCH_INTERVAL_SEC="${WATCH_INTERVAL_SEC:-300}"
STALL_LIMIT_SEC="${STALL_LIMIT_SEC:-900}"
TICKET_TIMEOUT_SEC="${TICKET_TIMEOUT_SEC:-10800}"
MODEL="${MODEL:-opus}"                   # orchestrator; workers are Sonnet
REVIEW_MODEL="${REVIEW_MODEL:-opus}"
REVIEW_MAX_TURNS="${REVIEW_MAX_TURNS:-60}"
REVIEW_TIMEOUT_SEC="${REVIEW_TIMEOUT_SEC:-1800}"
NOTE_LIMIT_CHARS="${NOTE_LIMIT_CHARS:-6000}" # per review and for the decision, in the ticket comment
SLOW_ROUNDS="${SLOW_ROUNDS:-2}"          # repair runs after a red `just check-slow`
SLOW_TIMEOUT_SEC="${SLOW_TIMEOUT_SEC:-3600}" # per `just check-slow`
SLOW_NOT_RUN=77                          # its exit code for "could not run"
MUTATION_REVIEW_MODEL="${MUTATION_REVIEW_MODEL:-$REVIEW_MODEL}" # judges the surviving mutants
IMPACT_LIMIT_CHARS="${IMPACT_LIMIT_CHARS:-12000}" # impact map in a review prompt
PLUGIN_DIR="${CLAUDE_CODE_PLUGIN_DIRS:-/opt/sandbox/plugin}"
USAGE_LIMIT_PCT="${USAGE_LIMIT_PCT:-80}" # 5h window at or above this: wait
WEEK_LIMIT_PCT="${WEEK_LIMIT_PCT:-95}"   # weekly window at or above this: stop the run
USAGE_RESUME_LEAD_SEC="${USAGE_RESUME_LEAD_SEC:-900}"
USAGE_URL="${USAGE_URL:-https://api.anthropic.com/api/oauth/usage}"
CREDENTIALS="${CREDENTIALS:-${CLAUDE_CONFIG_DIR:-${HOME}/.claude}/.credentials.json}"
CLAUDE_BIN="${CLAUDE_BIN:-claude}"
TOKEN_FILE="${TOKEN_FILE:-${HOME}/.sandbox/token}"

fail() {
  echo "ERROR: $*" >&2
  exit 1
}

[ $# -ge 2 ] || fail "usage: ticket-loop.sh <branch> <issue-number> [issue-number ...]: name the tickets in the order to build them"
BRANCH_NAME="$1"
shift
TICKET_ORDER=("$@")
for iid in "${TICKET_ORDER[@]}"; do
  [[ "$iid" =~ ^[0-9]+$ ]] || fail "not an issue number: ${iid}"
done
[ "$BRANCH_NAME" != "$BASE_BRANCH" ] || fail "the work branch must differ from ${BASE_BRANCH}"

cd "$(git rev-parse --show-toplevel)"

# ---------- Project, token, identity ----------
origin_url="$(git remote get-url origin)"
# git@host:group/project.git | ssh://git@host/group/project.git | https://host/group/project.git
host_and_path="$(sed -E 's#^(ssh://)?git@##; s#^https?://([^@/]*@)?##; s#\.git$##; s#:#/#' <<< "$origin_url")"
HOST_NAME="${host_and_path%%/*}"
PROJECT_PATH="${host_and_path#*/}"
PROJECT_ENC="${PROJECT_PATH//\//%2F}"

# github.com is GitHub; every other host is taken for a GitLab instance.
if [ -z "${TRACKER:-}" ]; then
  if [ "$HOST_NAME" = "github.com" ]; then TRACKER=github; else TRACKER=gitlab; fi
fi
case "$TRACKER" in
  gitlab) API="${TRACKER_API_URL:-https://${HOST_NAME}/api/v4}" ;;
  github) API="${TRACKER_API_URL:-https://api.github.com}" ;;
  *) fail "unknown TRACKER '${TRACKER}' (gitlab or github)" ;;
esac
PUSH_URL="${GIT_PUSH_URL:-https://${HOST_NAME}/${PROJECT_PATH}.git}"

TRACKER_TOKEN="${TRACKER_TOKEN:-${GITLAB_TOKEN:-${GH_TOKEN:-}}}"
if [ -z "$TRACKER_TOKEN" ] && [ -r "$TOKEN_FILE" ]; then
  TRACKER_TOKEN="$(cat "$TOKEN_FILE")"
fi
[ -n "$TRACKER_TOKEN" ] || fail "no access token; run 'just token' first"
export TRACKER_TOKEN

[ -n "$(git config user.name)" ] && [ -n "$(git config user.email)" ] ||
  fail "git identity missing; set user.name and user.email"
[ -z "$(git status --porcelain)" ] || fail "working tree is not clean; commit or discard first"

# The image's copy of the skill is root-owned, so a ticket cannot rewrite its
# own rules; the repo copy is only the fallback outside the sandbox image.
SKILL_FILE="${PLUGIN_DIR}/skills/implement-ticket/SKILL.md"
[ -r "$SKILL_FILE" ] || SKILL_FILE=".devcontainer/plugin/skills/implement-ticket/SKILL.md"
[ -r "$SKILL_FILE" ] || fail "implement-ticket skill not found"
SKILL_DIR="$(dirname "$SKILL_FILE")"
for brief in standards spec ponytail rules; do
  [ -r "${SKILL_DIR}/review-${brief}.md" ] || fail "review brief missing: review-${brief}.md (rebuild the container)"
done

LOG_DIR="${LOG_DIR:-${HOME}/ticket-loop-logs/${PROJECT_PATH//\//-}}"
STOP_FILE="${STOP_FILE:-${LOG_DIR}/STOP}"
mkdir -p "$LOG_DIR"

# shellcheck source=loop/tracker.sh
source "${LOOP_LIB}/tracker.sh"
# shellcheck source=loop/runs.sh
source "${LOOP_LIB}/runs.sh"
# shellcheck source=loop/prompts.sh
source "${LOOP_LIB}/prompts.sh"
# shellcheck source=loop/reviews.sh
source "${LOOP_LIB}/reviews.sh"
# shellcheck source=loop/slow.sh
source "${LOOP_LIB}/slow.sh"
# shellcheck source=loop/mutation.sh
source "${LOOP_LIB}/mutation.sh"

# ---------- State ----------
current_pid=""
current_pre_head=""
T_ROUND=1    # gate rounds used (1 + repairs), at most MAX_ROUNDS
T_REASON=""  # why the ticket failed; empty while it is fine
T_LOG=""     # log of the latest orchestrator run
T_SESSION="" # the orchestrator's session, resumed for repairs and findings
T_IID=""     # the ticket's number, for the commit message check
T_LIMIT=""   # yes when the ticket stopped on a usage limit
T_FINDINGS="" # what followed the review findings, for the pull request
T_REJECTED="" # yes when findings existed and no fix was committed
HOOKS_DIR="" # commit-msg hook for the Claude runs; empty = none
REVIEW_SUMMARY=""
REVIEW_FINDINGS="no"
REVIEW_FAILED=""
REVIEW_LIMIT="" # yes when a reviewer stopped on a usage limit
LATE_REVIEW=""  # verdict on code written after the tickets
PUSH_PROBLEM="" # why push_branch refused
DONE_TICKETS="" # "- Closes #iid" lines of this run, for the pull request
RUN_TICKETS=""  # the tickets of this run, the measure for late reviews
SLOW_STATE=""     # results for the pull request; empty = not run
MUTATION_STATE=""
MUTATION_NOTE=""  # the mutation judgements and what followed
PR_NOTES=""       # findings on code written after the tickets
SLOW_MARK=""      # marks in the pull request's title
MUTATION_MARK=""

# Everything up to the push. Returns 1 with T_REASON set when the ticket
# cannot be completed.
work_ticket() { # <iid> <title> <text> <pre_head> <stamp>
  local iid="$1" title="$2" text="$3" pre_head="$4" stamp="$5"
  local head_before exit_code=0 review_dir="${LOG_DIR}/issue-$1-$5.reviews"

  # 1. Implementation
  T_LOG="${LOG_DIR}/issue-${iid}-${stamp}.round1.jsonl"
  head_before="$(git rev-parse HEAD)"
  run_claude "$(main_prompt "$iid" "$title" "$text" "$pre_head")" "$T_LOG" "$pre_head" || exit_code=$?
  T_SESSION="$(session_id_of "$T_LOG")"
  check_run "$exit_code" "$head_before" yes || return 1

  # 2. Gates
  gates_with_repairs "$iid" "$title" "$pre_head" "$stamp" || return 1

  # 3. Reviews
  echo "  review: standards, spec, ponytail (independent runs)"
  run_reviews "$iid" "$title" "$text" "$pre_head" "$review_dir"
  if [ "$REVIEW_LIMIT" = "yes" ]; then
    T_REASON="usage limit"
    T_LIMIT=yes
    T_LOG="$review_dir"
    return 1
  fi
  if [ -n "$REVIEW_FAILED" ]; then
    T_REASON="review without a verdict: ${REVIEW_FAILED% }"
    T_LOG="$review_dir"
    return 1
  fi
  echo "  review: ${REVIEW_SUMMARY}"
  [ "$REVIEW_FINDINGS" = "yes" ] || return 0

  # 4. The orchestrator decides on the findings; fixes go through the gates
  T_LOG="${LOG_DIR}/issue-${iid}-${stamp}.findings.jsonl"
  head_before="$(git rev-parse HEAD)"
  exit_code=0
  orchestrator_run \
    "$(findings_prompt no "$iid" "$title" "$text" "$pre_head" "$review_dir")" \
    "$(findings_prompt yes "$iid" "$title" "$text" "$pre_head" "$review_dir")" \
    "$pre_head" || exit_code=$?
  REVIEW_NOTE="$(review_note "$review_dir" "$T_LOG")"
  check_run "$exit_code" "$head_before" no || return 1
  if [ "$(git rev-parse HEAD)" = "$head_before" ]; then
    echo "  review: no changes after the findings (all rejected; the reasons are posted to the issue)"
    T_FINDINGS="no fix committed, see the comment on #${iid}"
    T_REJECTED=yes
    return 0
  fi
  T_FINDINGS="fix committed, not reviewed again"
  gates_with_repairs "$iid" "$title" "$pre_head" "$stamp"
}

process_issue() { # <iid> <title> <text>; returns 2 on a usage limit, 3 when the run must stop
  local iid="$1" title="$2" text="$3" stamp pre_head commits
  stamp="$(date +%Y%m%d-%H%M%S)"
  pre_head="$(git rev-parse HEAD)"
  current_pre_head="$pre_head"
  T_ROUND=1
  T_REASON=""
  T_SESSION=""
  T_IID="$iid"
  T_LIMIT=""
  T_FINDINGS=""
  T_REJECTED=""
  REVIEW_NOTE=""
  prepare_commit_hook "$pre_head"

  echo "== Ticket #${iid}: ${title} (branch: ${BRANCH_NAME}) =="
  if ! work_ticket "$iid" "$title" "$text" "$pre_head" "$stamp"; then
    current_pre_head=""
    if [ "$T_LIMIT" = "yes" ]; then
      echo "  -> stopped on a usage limit; #${iid} stays ready and is retried next run"
      reset_to_clean_state "$pre_head"
      return 2
    fi
    [ -z "$REVIEW_NOTE" ] || comment "$iid" "$REVIEW_NOTE"
    echo "  -> FAILED: ${T_REASON} - see ${T_LOG}"
    reset_to_clean_state "$pre_head"
    set_labels "$iid" "$LABEL_FAILED" "$LABEL_READY"
    comment "$iid" "could not complete this ticket (${T_REASON}). Nothing was pushed. Log: ${T_LOG}"
    return 0
  fi
  current_pre_head=""
  [ -z "$REVIEW_NOTE" ] || comment "$iid" "$REVIEW_NOTE"

  commits="$(git rev-list --count "${pre_head}..HEAD")"
  if ! push_branch; then
    # Without the push the ticket is not done, and the next ticket would build
    # on a commit nobody can see. The next run starts from the remote branch.
    echo "  -> NOT PUSHED: ${PUSH_PROBLEM}"
    comment "$iid" "validated locally but not pushed: ${PUSH_PROBLEM}. Find the cause; the ticket stays as it is and is done again in the next run."
    return 3
  fi
  echo "  -> pushed to ${BRANCH_NAME}: ${commits} commit(s), ${T_ROUND} gate round(s), just check green"
  if [ "$T_REJECTED" = "yes" ]; then
    set_labels "$iid" "$LABEL_DONE" "${LABEL_READY},${LABEL_FAILED}"
    set_labels "$iid" "$LABEL_REJECTED" ""
  else
    set_labels "$iid" "$LABEL_DONE" "${LABEL_READY},${LABEL_FAILED},${LABEL_REJECTED}"
  fi
  DONE_TICKETS="${DONE_TICKETS}- Closes #${iid}: ${title}. Reviews: ${REVIEW_SUMMARY}${T_FINDINGS:+; findings: ${T_FINDINGS}}."$'\n'
  RUN_TICKETS="${RUN_TICKETS}### #${iid} ${title}"$'\n\n'"${text:0:8000}"$'\n\n'
  comment "$iid" "committed to \`${BRANCH_NAME}\` ($(git rev-parse --short HEAD), ${commits} commit(s)). \`just check\` is green after ${T_ROUND} gate round(s). Reviews: ${REVIEW_SUMMARY}${T_FINDINGS:+; findings: ${T_FINDINGS}}."
}

# Ctrl-C: stop the headless Claude too (own process group), leave the tree
# as the failure path would. Labels stay, so the next run retries.
on_interrupt() {
  echo
  echo "Interrupted. Stopping the running ticket..."
  jobs -p | xargs -r kill 2> /dev/null || true
  if [ -n "$current_pid" ] && kill -0 "$current_pid" 2>/dev/null; then
    kill -TERM -- "-${current_pid}" 2>/dev/null || true
    sleep 10
    kill -KILL -- "-${current_pid}" 2>/dev/null || true
  fi
  if [ -n "$current_pre_head" ]; then
    reset_to_clean_state "$current_pre_head"
    echo "Working tree reset to ${current_pre_head}."
  fi
  exit 130
}
trap on_interrupt INT TERM

# ---------- Ticket selection ----------
attempted=" "

# Prints the next ticket as JSON, or nothing when none is workable.
next_ticket() {
  local iid info blockers
  for iid in "${TICKET_ORDER[@]}"; do
    case "$attempted" in *" ${iid} "*) continue ;; esac
    info="$(tracker_issue "$iid")"
    if [ "$(jq -r '.state' <<< "$info")" != "opened" ]; then
      echo "Skipping #${iid}: not open." >&2
      attempted="${attempted}${iid} "
      continue
    fi
    if jq -e --arg l "$LABEL_DONE" '.labels | index($l) != null' >/dev/null <<< "$info"; then
      echo "Skipping #${iid}: already labelled '${LABEL_DONE}'." >&2
      attempted="${attempted}${iid} "
      continue
    fi
    blockers="$(open_blockers "$iid" "$(jq -r '.description' <<< "$info")")"
    if [ -n "$blockers" ]; then
      echo "Waiting  #${iid}: blocked by ${blockers}" >&2
      continue
    fi
    echo "$info"
    return 0
  done
}

# ---------- Main loop ----------
ensure_branch
ensure_architecture
ensure_parts
ensure_labels
base_at_start="$(remote_sha "$BASE_BRANCH")"
rm -f "$STOP_FILE"

count=0
run_complete="no" # yes when the run ended by itself, not on a stop, a limit or a failed push
while :; do
  if [ -f "$STOP_FILE" ]; then
    echo "Found ${STOP_FILE}, stopping."
    break
  fi
  if [ "$count" -ge "$MAX_TICKETS_PER_RUN" ]; then
    echo "Reached MAX_TICKETS_PER_RUN (${MAX_TICKETS_PER_RUN}), stopping."
    run_complete="yes"
    break
  fi
  ticket=""
  next_ticket > "${LOG_DIR}/.next" || true
  ticket="$(cat "${LOG_DIR}/.next")"
  rm -f "${LOG_DIR}/.next"
  if [ -z "$ticket" ]; then
    run_complete="yes"
    break
  fi

  usage_status=0
  wait_for_usage || usage_status=$?
  if [ "$usage_status" -eq 2 ]; then
    echo "STOP: weekly usage limit reached; the remaining tickets stay ready."
    break
  elif [ "$usage_status" -ne 0 ]; then
    echo "Found ${STOP_FILE} while waiting for the 5h window, stopping."
    break
  fi

  iid="$(jq -r '.iid' <<< "$ticket")"
  title="$(jq -r '.title' <<< "$ticket")"
  attempted="${attempted}${iid} "
  issue_status=0
  process_issue "$iid" "$title" "$(issue_text "$iid" "$(jq -r '.description' <<< "$ticket")")" || issue_status=$?
  if [ "$issue_status" -eq 2 ]; then
    echo "STOP: usage limit hit during #${iid}. Start the loop again after the reset."
    break
  elif [ "$issue_status" -eq 3 ]; then
    echo "STOP: #${iid} could not be pushed. Fix the cause, then start the loop again."
    break
  fi
  count=$((count + 1))

  if [ "$(remote_sha "$BASE_BRANCH")" != "$base_at_start" ]; then
    echo "STOP: '${BASE_BRANCH}' changed on the remote during this run. Find out who pushed before you continue."
    break
  fi
done

slow_checks
mutation_checks
open_pull_request
echo "Run finished. ${count} ticket(s) processed."
