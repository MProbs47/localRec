# shellcheck shell=bash
# Sourced by ticket-loop.sh: the prompts of the Claude runs. A few phrases in
# them are what tests/loop/bin/claude routes on; keep them on one line.

# The orchestrator's rules are the body of the implement-ticket skill, put
# into the prompt directly so the run does not depend on skill loading.
skill_body() {
  awk 'NR == 1 && $0 == "---" { front = 1; next } front && $0 == "---" { front = 0; next } !front' "$SKILL_FILE"
}

ticket_block() { # <iid> <title> <text> <pre_head>
  cat << EOF

## Ticket

Started by the ticket loop.

- Number: #$1
- Title: $2
- Fixed point: $4

$3
EOF
}

# The rules of a headless run, in every prompt that may start a session. The
# rules for all agents are in AGENTS.md, which Claude Code loads by itself.
loop_rules() {
  cat << 'EOF'

## Rules of the ticket loop

HEADLESS RULE - nobody answers questions, and this session ends the moment
you stop without a tool call; nothing resumes it.

- Run every command, agent and gate in the FOREGROUND and wait for its
  result in the same call (long ones with a timeout of up to 600000 ms, no
  run_in_background).
- Never end your turn while something still runs or the tree has
  uncommitted changes.
- Your commit is your very last tool call. When you commit nothing, leave
  the tree clean and say why in your final output.
- Where you would ask the owner, stop as your rules say and put the
  question in your final output.
- Do not amend existing commits.
EOF
}

main_prompt() { # <iid> <title> <text> <pre_head>
  skill_body
  ticket_block "$@"
  loop_rules
}

# The same text resumes the orchestrator or, if that fails, starts it fresh.
repair_prompt() { # <iid> <title> <check output> <pre_head>
  cat << EOF
You are the orchestrator. Your commit for issue #$1 ($2) is on the
current branch, but the external gate is red (gate files untouched, commit
message rules, "just check"). Its output:

$3

Find the cause and fix it through one Sonnet worker at a time (Agent tool,
model "sonnet"), or yourself for a one-line change. Run "just fix" and
"just check" until green and commit the fix as a new commit.

If the output says "Commit message rejected", replace your commits of this
ticket by one commit with a valid message instead ("git reset --soft $4",
then "git commit"); never touch commits before $4. This is the one
exception to the no-amend rule below.
$(loop_rules)
EOF
}

# The changed symbols with their direct callers and callees, so a reviewer
# starts at the code the change touches instead of searching for it. The gates
# have passed by now, so the script is the one from before the ticket. Projects
# from before the script existed get no map, and a failing script costs the
# review nothing.
impact_map() { # <pre_head>
  local map
  [ -f scripts/code-map.py ] || return 0
  map="$(python3 -I scripts/code-map.py impact "$1" 2> /dev/null)" || return 0
  printf '\n%s\n' "${map:0:IMPACT_LIMIT_CHARS}"
}

# A reviewer gets its fixed brief, the rules for every reviewer and the
# change, nothing about how the change was made. The Spec reviewer also gets
# the ticket, which is its spec; the mutation reviewer gets the faults.
review_prompt() { # <axis> <iid> <title> <text> <pre_head>
  cat "${SKILL_DIR}/review-$1.md"
  printf '\n'
  cat "${SKILL_DIR}/review-rules.md"
  cat << EOF

## Change under review

- Ticket: ${2:+#$2 }$3
- Fixed point: $5
- Diff: git diff $5 HEAD
- Commits: git log --oneline $5..HEAD
- Skill files folder: ${PLUGIN_DIR}/skills
- Project documents: AGENTS.md,
  docs/architecture.md (quality goals, constraints, building blocks),
  docs/architecture.toml (imports allowed between them), GLOSSARY.md,
  docs/adr/
EOF
  impact_map "$5"
  case "$1" in
    spec) printf '\n## The ticket\n\n%s\n' "$4" ;;
    mutation) printf '\n%s\n' "$4" ;;
  esac
}

findings_prompt() { # <fresh: yes|no> <iid> <title> <text> <pre_head> <review dir>
  local axis
  if [ "$1" = "yes" ]; then
    skill_body
    ticket_block "$2" "$3" "$4" "$5"
    printf '\nYour implementation of this ticket is already committed (git diff %s HEAD). Read it before you decide.\n\n' "$5"
  fi
  printf 'The three independent reviews of your change for issue #%s are in.\n' "$2"
  for axis in standards spec ponytail; do
    printf '\n## Review: %s\n\n%s\n' "$axis" "$(cat "$6/${axis}.txt")"
  done
  printf '\nDecide on every finding as section 4 of the implement-ticket rules says.\n'
  [ "$1" = "no" ] || loop_rules
}

fresh_intro() {
  echo "Read AGENTS.md and docs/architecture.md first."
}

slow_prompt() { # <check output>
  cat << EOF
$(fresh_intro)

The tickets of the branch "${BRANCH_NAME}" are implemented and pushed; each
passed "just check" and its reviews. The slow checks of the whole branch ("just check-slow": tests against real services) are red. Their output:

$1

The change of the branch: git diff origin/${BASE_BRANCH}...HEAD

Find the cause and fix the code, yourself or through one Sonnet worker at a
time (Agent tool, model "sonnet"). Where a fast test can show the fault,
make its regression test a fast one. Run "just fix", "just check" and
"just check-slow" until green and commit once, without a ticket number. If
the cause is not in the code (a service is down, a key is missing), change
nothing.
$(loop_rules)
EOF
}

slow_review_text() { # <output of the red slow checks>
  cat << EOF
This change is a repair, not a ticket. The slow checks ("just check-slow")
were red after the tickets below; the change is meant to fix that fault and
nothing else. Report under (b) any behaviour the tickets did not ask for and
under (d) any test, slow ones included, that it deleted, skipped or weakened.

### Output of the red slow checks

$(tail -n 60 "$1")

## The tickets of this run

${RUN_TICKETS}
EOF
}

mutant_list() { # <JSON array of mutants, with or without judgements>
  jq -r '.[] | "### \(.id)\n\n- Code: \(.file):\(.line)\(if (.symbol // "") != "" then " in \(.symbol)" else "" end), status \(.status)"
    + (if .verdict then "\n- Verdict: \(.verdict). \(.reason)\n- Missing example: \(.example)\n- Test file: \(.test)" else "" end)
    + "\n- The planted fault no test noticed:\n\n" + (.mutation | split("\n") | map("      " + .) | join("\n")) + "\n"' "$1"
}

mutation_review_text() { # <report>
  printf '## The faults no fast test noticed\n\n%s\n\n## The tickets of this run\n\n%s\n' \
    "$(jq '.mutants' "$1" | mutant_list /dev/stdin)" "$RUN_TICKETS"
}

mutation_fix_prompt() { # <the judged mutants that call for a test>
  cat << EOF
$(fresh_intro)

Mutation testing planted small faults in the code the branch
"${BRANCH_NAME}" changed. An independent reviewer judged every fault no fast test noticed and found that the tests miss the behaviour listed
below. Write these tests, and nothing else.

$(mutant_list "$1")

- Each test checks the named example through the public interface and must
  hold through any refactoring that keeps the behaviour. The planted fault is
  only the evidence: never write a test about how the code is built.
- Verdict "weak-test": sharpen the named existing test. Verdict
  "behaviour-gap": add a test in the named file.
- Change test files only. An example that cannot be tested without changing
  production code gets no test; say so.
- A test for an example that fails against the code as it is may show a
  fault in the code: do not change the code or bend the test, remove the
  test again and report a suspected fault.
- Run "just fix" and "just check" until green and commit once, without a
  ticket number.

End your final output with exactly one fenced json block, one entry per id:

    {"results": [{"id": "<id>", "outcome": "tested", "note": "<one sentence>"}]}

"outcome" is "tested", "not-tested" (say why) or "suspected-fault" (say
what the code did instead of the example); a suspected fault becomes an
issue for the owner.
$(loop_rules)
EOF
}

mutation_tests_text() { # <judged gaps>
  cat << EOF
This change adds tests, not a ticket. Mutation testing planted faults in the
code of this branch; a reviewer judged which of them show a gap in the tests
and named the missing example for each. The change is meant to add a test for
exactly these examples and to change nothing else.

Report under (a) a named example that has no test, under (b) anything the
change does beyond these examples, under (c) a test that does not show its
example: one that cannot fail, that checks how the code is built instead of
what it does, or that would break under a refactoring that keeps the
behaviour, and under (d) any existing test it deleted, skipped or weakened.

## The judged gaps

$(mutant_list "$1")
EOF
}
