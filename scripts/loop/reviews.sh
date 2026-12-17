# shellcheck shell=bash
# Sourced by ticket-loop.sh: the independent reviewers. They only read; the
# loop starts them, not the orchestrator.

# The verdict a review ends with: CLEAN, FINDINGS or nothing. Markdown
# decoration around the line is tolerated; the last verdict line counts.
review_verdict() { # <review file>
  # shellcheck disable=SC2016  # the backticks are part of the pattern
  grep -E '^[[:space:]>#*_`]*VERDICT:[[:space:]*_`]*(CLEAN|FINDINGS)[[:space:]*_`.]*$' "$1" 2> /dev/null |
    tail -1 | grep -oE 'CLEAN|FINDINGS' || true
}

review_text() { # <review file>: the review without its verdict line, shortened
  grep -vE 'VERDICT:[[:space:]*_`]*(CLEAN|FINDINGS)' "$1" | head -c "$NOTE_LIMIT_CHARS"
}

has_verdict() { # <review file>
  [ -n "$(review_verdict "$1")" ]
}

# Starts the named reviewers in parallel and waits for them. Each leaves
# <axis>.txt, <axis>.err and its exit code in <axis>.exit. Reviewers only
# read; whatever they changed anyway is discarded.
start_reviews() { # <iid> <title> <text> <pre_head> <review dir> <axis ...>
  local iid="$1" title="$2" text="$3" pre_head="$4" dir="$5" axis head_at_review exit_code model
  local axes=() pids=()
  shift 5
  axes=("$@")
  head_at_review="$(git rev-parse HEAD)"
  for axis in "${axes[@]}"; do
    model="$REVIEW_MODEL"
    [ "$axis" != "mutation" ] || model="$MUTATION_REVIEW_MODEL"
    timeout "$REVIEW_TIMEOUT_SEC" "$CLAUDE_BIN" -p "$(review_prompt "$axis" "$iid" "$title" "$text" "$pre_head")" \
      --model "$model" \
      --dangerously-skip-permissions \
      --max-turns "$REVIEW_MAX_TURNS" \
      > "${dir}/${axis}.txt" 2> "${dir}/${axis}.err" &
    pids+=("$!")
  done
  for axis in "${!axes[@]}"; do
    exit_code=0
    wait "${pids[$axis]}" || exit_code=$?
    echo "$exit_code" > "${dir}/${axes[$axis]}.exit"
  done
  if [ "$(git rev-parse HEAD)" != "$head_at_review" ] || [ -n "$(git status --porcelain)" ]; then
    echo "  review: a reviewer changed files - discarded"
    reset_to_clean_state "$head_at_review"
  fi
}

# True when a reviewer ended on a usage or rate limit: it failed, gave no
# verdict and says so. A review that merely writes about rate limits has a
# verdict and exit code 0.
review_hit_limit() { # <review dir> <axis>
  [ "$(cat "$1/$2.exit" 2> /dev/null || echo 0)" != "0" ] &&
    grep -qiE 'usage limit|limit reached|rate limit|rate_limit' "$1/$2.txt" "$1/$2.err" 2> /dev/null
}

# Three independent reviewers, started here and not by the orchestrator. A
# reviewer without a verdict is asked once more. Sets REVIEW_SUMMARY,
# REVIEW_FINDINGS (yes|no), REVIEW_FAILED (the reviews that still gave no
# verdict) and REVIEW_LIMIT (yes when a reviewer hit a usage limit).
run_reviews() { # <iid> <title> <text> <pre_head> <review dir>
  local axis attempt missing=()
  mkdir -p "$5"
  REVIEW_SUMMARY=""
  REVIEW_FINDINGS="no"
  REVIEW_FAILED=""
  REVIEW_LIMIT=""

  start_reviews "$@" standards spec ponytail
  for attempt in first second; do
    missing=()
    for axis in standards spec ponytail; do
      [ -n "$(review_verdict "$5/${axis}.txt")" ] && continue
      if review_hit_limit "$5" "$axis"; then
        REVIEW_LIMIT="yes"
        return 0
      fi
      missing+=("$axis")
    done
    [ "${#missing[@]}" -gt 0 ] && [ "$attempt" = "first" ] || break
    echo "  review: no verdict from ${missing[*]} - asking once more"
    for axis in "${missing[@]}"; do
      cp "$5/${axis}.txt" "$5/${axis}.first.txt"
    done
    start_reviews "$@" "${missing[@]}"
  done

  for axis in standards spec ponytail; do
    case "$(review_verdict "$5/${axis}.txt")" in
      CLEAN) REVIEW_SUMMARY="${REVIEW_SUMMARY}${axis} clean, " ;;
      FINDINGS)
        REVIEW_SUMMARY="${REVIEW_SUMMARY}${axis} findings, "
        REVIEW_FINDINGS="yes"
        ;;
      *) REVIEW_FAILED="${REVIEW_FAILED}${axis} " ;;
    esac
  done
  REVIEW_SUMMARY="${REVIEW_SUMMARY%, }"
}

# The findings and what the orchestrator made of them, as text for the
# issue. The decision is the final output of the orchestrator's run.
review_note() { # <review dir> <orchestrator log>
  local axis decision
  printf 'review findings and the decision on them.\n'
  for axis in standards spec ponytail; do
    [ "$(review_verdict "$1/${axis}.txt")" = "FINDINGS" ] || continue
    printf '\n### Review: %s\n\n%s\n' "$axis" "$(review_text "$1/${axis}.txt")"
  done
  decision="$(final_result "$2")"
  printf '\n### Decision of the orchestrator\n\n%s\n' "${decision:-not recorded; see $2}"
}

# Starts one reviewer and asks it once more when <check> refuses the answer.
ask_twice() { # <check> <what is missing> <iid> <title> <text> <pre_head> <dir> <axis>
  local check="$1" missing="$2" attempt
  shift 2
  for attempt in first second; do
    start_reviews "$@"
    "$check" "$5/$6.txt" && return 0
    [ "$attempt" = "second" ] || echo "  ${missing} - asking once more"
  done
  return 1
}

# Code written after the tickets is read once by the Spec reviewer. Findings
# are not fixed: they go into the pull request. Sets LATE_REVIEW to clean,
# findings or "no verdict".
late_review() { # <what the change is> <text that stands in for the ticket> <commit before> <review dir>
  LATE_REVIEW="no verdict"
  mkdir -p "$4"
  ask_twice has_verdict "review of the $1: no verdict" "" "$1" "$2" "$3" "$4" spec || return 0
  LATE_REVIEW="clean"
  [ "$(review_verdict "$4/spec.txt")" = "FINDINGS" ] || return 0
  LATE_REVIEW="findings"
  PR_NOTES+=$'\n'"Findings of the Spec reviewer on the $1 (not fixed):"$'\n\n'"$(review_text "$4/spec.txt")"$'\n'
}
