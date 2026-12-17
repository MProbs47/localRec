# shellcheck shell=bash
# Sourced by ticket-loop.sh: the slow checks, run once after the last ticket
# when the justfile has a "check-slow" recipe. Exit code 0 is green,
# SLOW_NOT_RUN means "could not run", anything else is red. Red goes to a
# fresh run, at most SLOW_ROUNDS times; a repair is pushed only once the
# gates and the slow checks are green, and the Spec reviewer reads it.


# Sets SLOW_STATE and SLOW_MARK. What was not pushed is discarded, so the
# pull request shows the state the tickets left.
slow_checks() {
  local log exit_code round=0 pushed
  log="${LOG_DIR}/slow-$(date +%Y%m%d-%H%M%S).log"
  [ -n "$DONE_TICKETS" ] || return 0
  grep -qE '^check-slow:' justfile 2> /dev/null || return 0
  SLOW_STATE="not run: the run stopped before its end"
  SLOW_MARK="[slow checks not run] "
  [ "$run_complete" = "yes" ] || return 0
  pushed="$(git rev-parse "refs/remotes/origin/${BRANCH_NAME}")"
  while :; do
    echo "== Slow checks: just check-slow (round $((round + 1))) =="
    exit_code=0
    timeout "$SLOW_TIMEOUT_SEC" just check-slow > "$log" 2>&1 || exit_code=$?
    reset_to_clean_state HEAD
    [ "$round" -gt 0 ] || cp "$log" "${log%.log}.first.log"
    SLOW_MARK="[slow checks red] "
    if [ "$exit_code" -eq 0 ] && [ "$round" -eq 0 ]; then
      SLOW_STATE="green" SLOW_MARK=""
      break
    elif [ "$exit_code" -eq 0 ]; then
      echo "  slow checks: green after the repair - spec review of the repair"
      late_review "repair of the slow checks on ${BRANCH_NAME}" "$(slow_review_text "${log%.log}.first.log")" \
        "$pushed" "${log%.log}.review"
      if push_branch; then
        SLOW_STATE="green after ${round} repair round(s); review of the repair: ${LATE_REVIEW}"
        case "$LATE_REVIEW" in
          clean) SLOW_MARK="" ;;
          findings) SLOW_MARK="[slow checks repair has findings] " ;;
          *) SLOW_MARK="[slow checks repair not reviewed] " ;;
        esac
        break
      fi
      SLOW_STATE="red: green after a repair that could not be pushed"
    elif [ "$exit_code" -eq "$SLOW_NOT_RUN" ]; then
      SLOW_STATE="not run: $(grep . "$log" | tail -n 1 | head -c 200 || true)"
      SLOW_MARK="[slow checks not run] "
    elif [ "$round" -ge "$SLOW_ROUNDS" ]; then
      SLOW_STATE="red after ${round} repair round(s), see the log of the run"
    else
      round=$((round + 1))
      echo "  slow checks: red - repair run ${round} of ${SLOW_ROUNDS}"
      fresh_run "$(slow_prompt "$(tail -n 120 "$log")")" "${log%.log}.round${round}.jsonl" yes && continue
      SLOW_STATE="red: repair run ${round} failed (${T_REASON})"
    fi
    reset_to_clean_state "$pushed"
    break
  done
  echo "  slow checks: ${SLOW_STATE} - ${log}"
}
