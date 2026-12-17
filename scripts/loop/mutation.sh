# shellcheck shell=bash
# Sourced by ticket-loop.sh: mutation testing of the code the branch changed,
# run once after the slow checks when the justfile has a "check-mutation"
# recipe. A reviewer judges every fault no fast test noticed; only a judged
# "weak-test" or "behaviour-gap" gets a test, written by a fresh run that may
# change test files only. Design problems and suspected faults become issues
# for triage. Nothing is fixed without a judgement, and no score decides.


# Verdicts that call for a test; every other verdict changes nothing.
MUTATION_FIXABLE='["weak-test", "behaviour-gap"]'
MUTATION_VERDICTS='["equivalent", "tool-artefact", "low-risk", "internal-detail", "weak-test", "behaviour-gap", "design-problem"]'
# What the run that adds the tests may touch.
TEST_FILES='(^|/)tests?/|(^|/)test_[^/]*\.py$|(^|/)conftest\.py$|\.test\.[cm]?[jt]sx?$'

mutation_report() { # <base> <file>; returns 1 without a valid report
  local status=0
  timeout "$SLOW_TIMEOUT_SEC" just check-mutation "$1" > "$2" 2> "$2.err" || status=1
  reset_to_clean_state HEAD
  [ "$status" -eq 0 ] && jq -e '(.counts.total | type == "number") and (.mutants | type == "array")' "$2" > /dev/null 2>&1
}

last_json_block() { # <text file>
  # shellcheck disable=SC2016  # the backticks are part of the pattern
  awk '
    /^[[:space:]]*```json[[:space:]]*$/ { inside = 1; block = ""; next }
    /^[[:space:]]*```[[:space:]]*$/     { if (inside) last = block; inside = 0; next }
    inside                              { block = block $0 "\n" }
    END                                 { printf "%s", last }
  ' "$1"
}

# One issue per place (file and symbol), not per planted fault: several
# faults in one function usually share their cause. The text is built from
# facts, not written by a model. Prints the issue references.
mutation_issues() { # <findings as JSON array> <title prefix> <first paragraph>
  local group title text number refs=""
  while IFS= read -r group; do
    title="$2: $(jq -r '.[0] | .file + (if (.symbol // "") != "" then " (\(.symbol))" else "" end)' <<< "$group")"
    text="$3"$'\n\n'"$(jq -r '.[] | "- `\(.id)` at \(.file):\(.line): \(.reason)\(if .example then " Expected: \(.example)" else "" end)\n\n"
      + (.mutation | split("\n") | map("      " + .) | join("\n")) + "\n"' <<< "$group")"
    text="${text}"$'\n'"Found by the ticket loop on \`${BRANCH_NAME}\` after $(grep -oE '^- Closes #[0-9]+' <<< "$DONE_TICKETS" | grep -oE '#[0-9]+' | paste -sd ' ')."
    if number="$(triage_issue "$title" "$text")"; then
      refs="${refs}#${number} "
    else
      refs="${refs}(no issue could be opened for ${title#*: }) "
    fi
  done < <(jq -c 'group_by([.file, .symbol]) | .[]' "$1")
  echo "${refs% }"
}

# The reviewer's last fenced json block, checked against the report: every
# listed mutant judged exactly once, a known verdict, a reason, and for the
# verdicts that call for a test the example and the test file. Prints the
# mutants joined with their judgements; returns 1 when anything is off.
mutation_judgements() { # <report> <review text>
  last_json_block "$2" | jq -e --slurpfile report "$1" --argjson fixable "$MUTATION_FIXABLE" --argjson verdicts "$MUTATION_VERDICTS" '
    ($report[0].mutants) as $mutants
    | if (.judgements | type) != "array" then error("no judgements") else . end
    | if (.judgements | map(.id) | sort) != ($mutants | map(.id) | sort) then error("ids differ") else . end
    | [.judgements[] as $j
        | if ($verdicts | index($j.verdict)) == null or (($j.reason // "") == "") then error("bad verdict") else . end
        | if ($fixable | index($j.verdict)) != null and ((($j.example // "") == "") or (($j.test // "") == "")) then error("no example") else . end
        | ($mutants[] | select(.id == $j.id)) + $j]' 2> /dev/null
}

valid_judgement() { # <review file>; leaves judgements.json next to it
  mutation_judgements "$(dirname "$1")/report.json" "$1" > "$(dirname "$1")/judgements.json"
}

only_tests() { # <commit before>; sets T_REASON when a changed file is no test
  local other
  other="$(git diff --name-only "$1" HEAD | grep -vE "$TEST_FILES" | paste -sd ' ' || true)"
  [ -z "$other" ] || T_REASON="it changed files that are not tests: ${other}"
  [ -z "$other" ]
}

# Sets MUTATION_STATE, MUTATION_NOTE and MUTATION_MARK.
mutation_checks() {
  local dir base pushed summary tally fixable added still output refs
  [ -n "$DONE_TICKETS" ] || return 0
  grep -qE '^check-mutation( |:)' justfile 2> /dev/null || return 0
  MUTATION_STATE="not run: the run stopped before its end"
  [ "$run_complete" = "yes" ] || return 0
  MUTATION_STATE="not run: the slow checks are red"
  case "$SLOW_STATE" in red*) return 0 ;; esac
  MUTATION_STATE="not run: review-mutation.md is missing in the skill folder (rebuild the container)"
  [ -r "${SKILL_DIR}/review-mutation.md" ] || return 0

  dir="${LOG_DIR}/mutation-$(date +%Y%m%d-%H%M%S)"
  mkdir -p "$dir"
  base="$(git merge-base "origin/${BASE_BRANCH}" HEAD)"
  pushed="$(git rev-parse "refs/remotes/origin/${BRANCH_NAME}")"
  echo "== Mutation testing of the code changed since ${base:0:9} =="
  if ! mutation_report "$base" "$dir/report.json"; then
    MUTATION_STATE="not run: $(grep . "$dir/report.json.err" | tail -n 1 | head -c 200 || true)"
    echo "  mutation: ${MUTATION_STATE}"
    return 0
  fi
  summary="$(jq -r '"\(.counts.total) planted fault(s) in the changed code, \(.counts.killed) noticed by the fast tests, \(.counts.survived + .counts["no-coverage"]) not"
    + (if (.notes | length) > 0 then " (\(.notes | join("; ")))" else "" end)' "$dir/report.json")"
  MUTATION_STATE="$summary"
  echo "  mutation: ${summary}"
  [ "$(jq '.mutants | length' "$dir/report.json")" -gt 0 ] || return 0

  echo "  mutation: review of the unnoticed faults (${MUTATION_REVIEW_MODEL})"
  if ! ask_twice valid_judgement "mutation: no valid judgement" "" "mutation testing on ${BRANCH_NAME}" \
    "$(mutation_review_text "$dir/report.json")" "$base" "$dir" mutation; then
    MUTATION_STATE="${summary}; not judged (the reviewer gave no valid judgement), so nothing was changed"
    return 0
  fi
  tally="$(jq -r 'group_by(.verdict) | map("\(length) \(.[0].verdict)") | join(", ")' "$dir/judgements.json")"
  MUTATION_NOTE="$(jq -r '.[] | "- `\(.id)` \(.file):\(.line) **\(.verdict)**: \(.reason)\(if .example then " Missing example: \(.example)" else "" end)"' \
    "$dir/judgements.json" | head -c "$NOTE_LIMIT_CHARS")"
  MUTATION_STATE="${summary}; judged: ${tally}"
  echo "  mutation: judged: ${tally}"
  jq '[.[] | select(.verdict == "design-problem")]' "$dir/judgements.json" > "$dir/design.json"
  if [ "$(jq 'length' "$dir/design.json")" -gt 0 ]; then
    refs="$(mutation_issues "$dir/design.json" "Design problem" \
      "Mutation testing planted the faults below and no fast test noticed them. The reviewer judged that the behaviour cannot be tested through the public interface without changing production code. Nothing was changed; a change of the design is the owner's decision.")"
    MUTATION_NOTE="${MUTATION_NOTE}"$'\n\n'"Design problems, opened for triage: ${refs}"
    echo "  mutation: design problem(s) opened for triage: ${refs}"
  fi
  jq --argjson fixable "$MUTATION_FIXABLE" '[.[] | select(.verdict as $v | $fixable | index($v) != null)]' \
    "$dir/judgements.json" > "$dir/fixable.json"
  fixable="$(jq 'length' "$dir/fixable.json")"
  [ "$fixable" -gt 0 ] || return 0

  echo "  mutation: tests for ${fixable} judged gap(s)"
  if ! fresh_run "$(mutation_fix_prompt "$dir/fixable.json")" "$dir/fix.jsonl" no only_tests; then
    MUTATION_STATE="${MUTATION_STATE}; no tests added (${T_REASON})"
    reset_to_clean_state "$pushed"
    return 0
  fi
  output="$(final_result "$dir/fix.jsonl")"
  MUTATION_NOTE="${MUTATION_NOTE}"$'\n\n'"What the run that adds the tests reported:"$'\n\n'"${output:-nothing}"
  printf '%s\n' "$output" > "$dir/fix.txt"
  if last_json_block "$dir/fix.txt" | jq -e --slurpfile fixable "$dir/fixable.json" '
      [.results[] | select(.outcome == "suspected-fault") as $r
        | ($fixable[0][] | select(.id == $r.id)) + {reason: $r.note}]
      | if length > 0 then . else error("none") end' > "$dir/suspected.json" 2> /dev/null; then
    refs="$(mutation_issues "$dir/suspected.json" "Suspected fault" \
      "A reviewer named the example below as behaviour the tests should show. The test written for it failed against the code as it is, so the code may be wrong. The test was removed again and the code was not changed.")"
    MUTATION_NOTE="${MUTATION_NOTE}"$'\n\n'"Suspected faults, opened for triage: ${refs}"
    echo "  mutation: suspected fault(s) opened for triage: ${refs}"
  fi
  if [ "$(git rev-parse HEAD)" = "$pushed" ]; then
    MUTATION_STATE="${MUTATION_STATE}; no tests added (see below)"
    return 0
  fi
  added="tests added"
  if mutation_report "$base" "$dir/after.json"; then
    still="$(jq --slurpfile after "$dir/after.json" '[.[] | select(.id as $id | $after[0].mutants | map(.id) | index($id) != null)] | length' "$dir/fixable.json")"
    added="tests added for ${fixable} judged gap(s), $((fixable - still)) of the faults now noticed"
  fi
  echo "  mutation: spec review of the added tests"
  late_review "tests after the mutation judgement on ${BRANCH_NAME}" "$(mutation_tests_text "$dir/fixable.json")" \
    "$pushed" "$dir/tests-review"
  added="${added}; review of the tests: ${LATE_REVIEW}"
  if push_branch; then
    MUTATION_STATE="${MUTATION_STATE}; ${added}"
    case "$LATE_REVIEW" in
      findings) MUTATION_MARK="[mutation tests have findings] " ;;
      "no verdict") MUTATION_MARK="[mutation tests not reviewed] " ;;
    esac
  else
    MUTATION_STATE="${MUTATION_STATE}; ${added}, but they could not be pushed"
    reset_to_clean_state "$pushed"
  fi
  echo "  mutation: ${added}"
}
