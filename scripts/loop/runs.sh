# shellcheck shell=bash
# Sourced by ticket-loop.sh: the branch, the Claude runs and the gates they
# have to pass.

# Weekly window at or above WEEK_LIMIT_PCT: returns 2, the run stops (waiting
# days makes no sense). 5h window below USAGE_LIMIT_PCT: go; otherwise sleep
# until USAGE_RESUME_LEAD_SEC before the reset. Unreadable usage does not
# block the run. Returns 1 if the STOP file appears while waiting.
wait_for_usage() {
  local token usage pct week resets_at wake
  token="$(jq -r '.claudeAiOauth.accessToken // empty' "$CREDENTIALS" 2>/dev/null || true)"
  usage="$(curl -s --max-time 20 -H "Authorization: Bearer ${token}" \
    -H "anthropic-beta: oauth-2025-04-20" "$USAGE_URL" 2>/dev/null || true)"
  week="$(jq -r '.seven_day.utilization // empty' 2>/dev/null <<< "$usage" || true)"
  if [ -n "$week" ] && [ "${week%.*}" -ge "$WEEK_LIMIT_PCT" ]; then
    echo "  usage: weekly window at ${week}% (reset $(jq -r '.seven_day.resets_at' <<< "$usage"))"
    return 2
  fi
  pct="$(jq -r '.five_hour.utilization // empty' 2>/dev/null <<< "$usage" || true)"
  if [ -z "$pct" ]; then
    echo "  usage: 5h window unreadable - starting anyway"
    return 0
  fi
  if [ "${pct%.*}" -lt "$USAGE_LIMIT_PCT" ]; then
    echo "  usage: 5h window at ${pct}% - go"
    return 0
  fi
  resets_at="$(jq -r '.five_hour.resets_at' <<< "$usage")"
  wake=$(($(date -d "$resets_at" +%s) - USAGE_RESUME_LEAD_SEC))
  echo "  usage: 5h window at ${pct}% - waiting until $(date -d "@${wake}" '+%H:%M') (reset ${resets_at})"
  while [ "$(date +%s)" -lt "$wake" ]; do
    [ -f "$STOP_FILE" ] && return 1
    sleep "${USAGE_POLL_SEC:-60}"
  done
  return 0
}

ensure_branch() {
  remote_git fetch --quiet "$PUSH_URL" "+refs/heads/*:refs/remotes/origin/*"
  # The work branch is cut from the remote base. A commit that exists only
  # locally (typically the architecture from /sandbox:plan) would be missing.
  if git rev-parse --verify --quiet "refs/heads/${BASE_BRANCH}" > /dev/null &&
    ! git merge-base --is-ancestor "refs/heads/${BASE_BRANCH}" "origin/${BASE_BRANCH}"; then
    fail "local ${BASE_BRANCH} has commits that are not on the remote (for example the architecture from /sandbox:plan). Push ${BASE_BRANCH} from the host first, then start again"
  fi
  local start="origin/${BASE_BRANCH}"
  if git rev-parse --verify --quiet "refs/remotes/origin/${BRANCH_NAME}" > /dev/null; then
    start="origin/${BRANCH_NAME}"
  fi
  # `checkout -B` below resets the local branch; never let it drop local-only commits.
  if git rev-parse --verify --quiet "refs/heads/${BRANCH_NAME}" > /dev/null &&
    ! git merge-base --is-ancestor "refs/heads/${BRANCH_NAME}" "$start"; then
    fail "local branch '${BRANCH_NAME}' has commits that are not on ${start}; push it or delete it, then start again"
  fi
  if git rev-parse --verify --quiet "refs/remotes/origin/${BRANCH_NAME}" >/dev/null; then
    if git merge-base --is-ancestor "origin/${BRANCH_NAME}" "origin/${BASE_BRANCH}"; then
      fail "branch '${BRANCH_NAME}' is already merged into ${BASE_BRANCH}; start the next piece of work on a new branch"
    fi
    echo "Branch '${BRANCH_NAME}' exists on the remote - continuing on it."
    git checkout --quiet -B "$BRANCH_NAME" "origin/${BRANCH_NAME}"
  else
    echo "Branch '${BRANCH_NAME}' is new - creating it from ${BASE_BRANCH}."
    git checkout --quiet -B "$BRANCH_NAME" "origin/${BASE_BRANCH}"
  fi
}

# The orchestrator and the reviewers judge every ticket against
# docs/architecture.md. The template's placeholder date marks the unwritten
# document; projects from before the document existed are let through.
ensure_architecture() {
  [ "${ALLOW_EMPTY_ARCHITECTURE:-}" != "1" ] || return 0
  [ -f docs/architecture.md ] || return 0
  if grep -q 'YYYY-MM-DD' docs/architecture.md; then
    fail "docs/architecture.md is still the empty template. Run /sandbox:plan, push ${BASE_BRANCH} from the host, then start again (ALLOW_EMPTY_ARCHITECTURE=1 starts anyway)"
  fi
}

# Without a part a project has no checks for code, so a ticket would be built
# unchecked. The parts come from docs/layout.toml, not from `stack`; the gate
# of each declared language names a toolchain the sandbox lacks, in one line.
ensure_parts() {
  local languages lang
  languages="$(python3 scripts/layout.py --roots | cut -f2 | sort -u)" ||
    fail "the parts cannot be read (above). Fix docs/layout.toml with /sandbox:plan, push ${BASE_BRANCH} from the host, then start again"
  [ -n "$languages" ] ||
    fail "no part yet (docs/layout.toml). Decide the stack with /sandbox:plan, which declares the parts, push ${BASE_BRANCH} from the host, then start again"
  for lang in $languages; do ./scripts/each-part.sh "$lang" > /dev/null; done
}

# Back to a known-good commit; everything uncommitted is discarded so a
# failed ticket does not leak into the next one. Ignored files stay.
reset_to_clean_state() {
  git reset --quiet --hard "$1"
  git clean --quiet -fd
}

# Seconds since the last sign of life: the newest file in the repo
# (workers editing) or the log (orchestrator events).
seconds_since_activity() {
  local newest
  newest="$({
    find . \( -path ./.git -o -name node_modules -o -name .venv \) -prune -o -type f -printf '%T@\n' 2>/dev/null
    stat -c '%Y' "$1"
  } | sort -n | tail -1)"
  echo $(($(date +%s) - ${newest%.*}))
}

# Every WATCH_INTERVAL_SEC: is the run alive, working, and inside the
# rules? A violation kills the whole process group; the reason goes to
# <log>.abort.
watchdog() { # <pid> <log> <pre_head>
  local pid="$1" log_file="$2" pre_head="$3"
  local started base_before branch_before reason idle elapsed waited
  started="$(date +%s)"
  base_before="$(git rev-parse "origin/${BASE_BRANCH}")"
  branch_before="$(git rev-parse --abbrev-ref HEAD)"
  rm -f "${log_file}.abort"

  while kill -0 "$pid" 2>/dev/null; do
    # Short naps, so a finished run is noticed at once and not only at the
    # end of the interval.
    waited=0
    while [ "$waited" -lt "$WATCH_INTERVAL_SEC" ] && kill -0 "$pid" 2>/dev/null; do
      sleep 2
      waited=$((waited + 2))
    done
    kill -0 "$pid" 2>/dev/null || break
    reason=""
    idle="$(seconds_since_activity "$log_file")"
    elapsed=$(($(date +%s) - started))
    if [ "$idle" -gt "$STALL_LIMIT_SEC" ]; then
      reason="no activity for ${idle}s"
    elif [ "$elapsed" -gt "$TICKET_TIMEOUT_SEC" ]; then
      reason="run exceeded ${TICKET_TIMEOUT_SEC}s"
    elif [ "$(git rev-parse --abbrev-ref HEAD)" != "$branch_before" ]; then
      reason="branch changed away from ${branch_before}"
    elif [ "$(git rev-parse "origin/${BASE_BRANCH}")" != "$base_before" ]; then
      reason="${BASE_BRANCH} was moved"
    elif ! git merge-base --is-ancestor "$pre_head" HEAD; then
      reason="history before this ticket was rewritten"
    fi
    if [ -n "$reason" ]; then
      echo "  watchdog: ABORT - ${reason}"
      echo "$reason" > "${log_file}.abort"
      kill -TERM -- "-${pid}" 2>/dev/null || true
      sleep "${KILL_GRACE_SEC:-30}"
      kill -KILL -- "-${pid}" 2>/dev/null || true
      break
    fi
    echo "  watchdog: ok - ${elapsed}s elapsed, last activity ${idle}s ago, $(git rev-list --count "${pre_head}..HEAD") commit(s) so far"
  done
}

# Puts the commit message rules, as they were before the ticket, into a
# commit-msg hook outside the repo. Only the Claude runs get it (through the
# environment), so the repo's git configuration stays untouched. The hook is
# the fast feedback; run_gates checks the messages again.
prepare_commit_hook() { # <pre_head>
  local dir="${LOG_DIR}/hooks" own hook name
  HOOKS_DIR="$dir"
  rm -rf "$dir"
  mkdir -p "$dir"
  # The project's own hooks keep running: each is called from the loop's folder.
  own="$(git rev-parse --path-format=absolute --git-path hooks)"
  for hook in "$own"/*; do
    name="${hook##*/}"
    [ -f "$hook" ] && [ -x "$hook" ] && [ "$name" != "commit-msg" ] || continue
    # shellcheck disable=SC2016  # "$@" belongs to the hook, not to this script
    printf '#!/bin/sh\nexec "%s" "$@"\n' "$hook" > "${dir}/${name}"
  done
  {
    printf '#!/bin/sh\n'
    # shellcheck disable=SC2016  # $1 belongs to the hook, not to this script
    [ ! -x "${own}/commit-msg" ] || printf '"%s" "$1" || exit 1\n' "${own}/commit-msg"
    if git show "$1:scripts/check-commit-msg.py" > "${dir}/check-commit-msg.py" 2> /dev/null; then
      # shellcheck disable=SC2016
      printf 'exec python3 -I "%s/check-commit-msg.py" "$1"\n' "$dir"
    else
      echo "  note: scripts/check-commit-msg.py missing at $1 - commit messages are not checked" >&2
    fi
  } > "${dir}/commit-msg"
  chmod +x "$dir"/*
}

# Every commit message since <pre_head>, checked with the rules from <pre_head>.
check_commit_messages() { # <pre_head>
  local checker sha failed=0
  checker="$(git show "$1:scripts/check-commit-msg.py" 2> /dev/null)" || return 0
  for sha in $(git rev-list --reverse "$1..HEAD"); do
    git log -1 --format=%B "$sha" > "${LOG_DIR}/.commit-msg"
    COMMIT_MSG_ISSUE="$T_IID" COMMIT_MSG_COMMIT="$sha" python3 -I - "${LOG_DIR}/.commit-msg" <<< "$checker" || failed=1
  done
  rm -f "${LOG_DIR}/.commit-msg"
  [ "$failed" -eq 0 ] && echo "commit messages ok"
}

run_claude() { # <prompt> <log> <pre_head> [session to resume]; returns the exit code (124 = watchdog)
  local exit_code resume=() hook_env=()
  if [ -n "${4:-}" ]; then
    resume=(--resume "$4")
  fi
  if [ -n "$HOOKS_DIR" ]; then
    hook_env=(GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath "GIT_CONFIG_VALUE_0=${HOOKS_DIR}")
  fi
  set +e
  env "COMMIT_MSG_ISSUE=${T_IID}" "${hook_env[@]}" setsid "$CLAUDE_BIN" -p "$1" "${resume[@]}" \
    --model "$MODEL" \
    --dangerously-skip-permissions \
    --output-format stream-json --verbose \
    --max-turns "$MAX_TURNS" \
    > "$2" 2>&1 &
  current_pid=$!
  watchdog "$current_pid" "$2" "$3"
  wait "$current_pid"
  exit_code=$?
  current_pid=""
  set -e
  if [ -s "$2.abort" ]; then
    echo "  -> watchdog aborted: $(cat "$2.abort")"
    exit_code=124
  fi
  return "$exit_code"
}

session_id_of() { # <log>
  grep -o '"session_id":"[^"]*"' "$1" 2> /dev/null | head -1 | cut -d'"' -f4 || true
}

# Runs the orchestrator again: resumes its session so it still knows the
# code; if that is not possible, starts fresh with the self-contained prompt.
orchestrator_run() { # <prompt when resumed> <prompt when fresh> <pre_head>; returns the exit code
  local exit_code=0 head_before
  head_before="$(git rev-parse HEAD)"
  if [ -n "$T_SESSION" ]; then
    run_claude "$1" "$T_LOG" "$3" "$T_SESSION" || exit_code=$?
    if [ "$exit_code" -eq 0 ] || [ "$(git rev-parse HEAD)" != "$head_before" ] || [ -n "$(git status --porcelain)" ]; then
      return "$exit_code"
    fi
    echo "  note: could not resume the session (exit ${exit_code}) - starting fresh"
    T_SESSION=""
    T_LOG="${T_LOG%.jsonl}.fresh.jsonl"
    exit_code=0
  fi
  run_claude "$2" "$T_LOG" "$3" || exit_code=$?
  T_SESSION="$(session_id_of "$T_LOG")"
  return "$exit_code"
}

result_event() { # <log>: the final result event of a Claude run
  grep -E '^\{.*"type":[[:space:]]*"result"' "$1" 2> /dev/null | tail -1
}

final_result() { # <log>: the run's final output, shortened for a comment
  result_event "$1" | jq -r '.result // empty' 2> /dev/null | head -c "$NOTE_LIMIT_CHARS" || true
}

# True when a Claude run ended on a usage or rate limit, judged from its
# final result event only (not from anything the code or a review says).
hit_usage_limit() { # <log>
  result_event "$1" |
    jq -e '(.is_error == true) and ((.result // "" | test("usage limit|limit reached|rate limit|rate_limit"; "i")) or (.api_error_status == 429))' \
      > /dev/null 2>&1
}

# Judges a finished orchestrator run; sets T_REASON when it is not acceptable.
check_run() { # <exit code> <head before> <commit required: yes|no>
  if [ "$1" -ne 0 ] && hit_usage_limit "$T_LOG"; then
    T_REASON="usage limit"
    T_LIMIT=yes
  elif [ "$1" -ne 0 ]; then
    T_REASON="Claude exited with $1"
  elif [ -n "$(git status --porcelain)" ]; then
    T_REASON="uncommitted changes left behind"
  elif [ "$3" = "yes" ] && [ "$(git rev-parse HEAD)" = "$2" ]; then
    T_REASON="no new commit"
  fi
  [ -z "$T_REASON" ]
}

# The gates that count: run here, not reported by the agent. First the guard
# against changed gate files and the commit message rules (their copies from
# before the ticket, so the ticket cannot switch them off), then just check.
# python3 -I keeps a module planted in the repo from replacing a standard one.
run_gates() { # <pre_head>
  local guard
  if guard="$(git show "$1:scripts/check-gates.py" 2> /dev/null)"; then
    python3 -I - "$1" <<< "$guard" || return 1
  else
    echo "note: scripts/check-gates.py missing at $1 - guard skipped"
  fi
  check_commit_messages "$1" || return 1
  just check
}

# Runs the gates; while red, sends the output back to the orchestrator, until
# green or MAX_ROUNDS is used up. Sets T_REASON on failure.
gates_with_repairs() { # <iid> <title> <pre_head> <stamp>
  local check_log="${LOG_DIR}/issue-$1-$4.check.log" head_before exit_code prompt
  while :; do
    echo "  gate: gates untouched, commit messages, just check (round ${T_ROUND})"
    if run_gates "$3" > "$check_log" 2>&1; then
      return 0
    fi
    if [ -n "$(git status --porcelain)" ]; then
      T_REASON="the gate left uncommitted changes"
      return 1
    fi
    if [ "$T_ROUND" -ge "$MAX_ROUNDS" ]; then
      T_REASON="gate still red after ${MAX_ROUNDS} round(s)"
      return 1
    fi
    T_ROUND=$((T_ROUND + 1))
    echo "  gate: red - sending the output back (round ${T_ROUND} of ${MAX_ROUNDS})"
    T_LOG="${LOG_DIR}/issue-$1-$4.round${T_ROUND}.jsonl"
    prompt="$(repair_prompt "$1" "$2" "$(tail -n 80 "$check_log")" "$3")"
    head_before="$(git rev-parse HEAD)"
    exit_code=0
    orchestrator_run "$prompt" "$prompt" "$3" || exit_code=$?
    check_run "$exit_code" "$head_before" yes || return 1
  done
}

# A fresh Claude session after the tickets (a repair, tests after a judgement).
# A new commit must pass <check> when one is named, then the gates; returns 1
# with T_REASON set otherwise.
fresh_run() { # <prompt> <log> <commit required: yes|no> [check]
  local head_before exit_code=0
  head_before="$(git rev-parse HEAD)"
  T_REASON="" T_SESSION="" T_IID="" T_LIMIT="" T_LOG="$2"
  prepare_commit_hook "$head_before"
  current_pre_head="$head_before"
  run_claude "$1" "$T_LOG" "$head_before" || exit_code=$?
  current_pre_head=""
  check_run "$exit_code" "$head_before" "$3" || return 1
  [ "$(git rev-parse HEAD)" != "$head_before" ] || return 0
  [ -z "${4:-}" ] || "$4" "$head_before" || return 1
  run_gates "$head_before" > "${2%.jsonl}.check.log" 2>&1 && return 0
  T_REASON="the gate is red after this run"
  return 1
}

# Only this script pushes to the work branch, and only when the branch on the
# remote is where the last push left it: otherwise someone else pushed, or
# the agent did against its rules. Returns 1 with PUSH_PROBLEM set.
push_branch() {
  local expected found
  expected="$(git rev-parse --verify --quiet "refs/remotes/origin/${BRANCH_NAME}" || true)"
  found="$(remote_sha "$BRANCH_NAME" || echo unreadable)"
  if [ "$found" != "$expected" ]; then
    PUSH_PROBLEM="\`${BRANCH_NAME}\` on the remote is at '${found:-absent}', the loop left it at '${expected:-absent}'"
    return 1
  fi
  if ! remote_git push --quiet "$PUSH_URL" "HEAD:refs/heads/${BRANCH_NAME}"; then
    PUSH_PROBLEM="the push failed"
    return 1
  fi
  git update-ref "refs/remotes/origin/${BRANCH_NAME}" HEAD
}
