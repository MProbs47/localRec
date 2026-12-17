REVIEWER: mutation

Mutation testing planted small faults in the code this branch changed and ran the fast tests against each. Below are the faults no test noticed. Judge each one: nothing is fixed before you have judged it, and nothing you do not name as a gap is fixed at all.

Read the mutated code, the code it connects to and the tests that run it. A surviving mutant is evidence, not a verdict: some change nothing anyone could observe, some sit where a fault would cost little. The count of mutants is no goal.

Status `survived`: a test ran the line and did not notice. Status `no-coverage`: no test ran it.

Ask these questions in order and stop at the first that settles the mutant:

1. `equivalent`: does the mutated code behave the same for every input the program can receive?
2. `tool-artefact`: is it noise of the tool, such as a changed log or error text nobody asserts on purpose, or a mutant in generated code?
3. `low-risk`: measured against the quality goals and constraints in `docs/architecture.md` and against the ticket, would a fault here cost so little that a test is not worth its upkeep? Say what you assume.
4. `internal-detail`: could the difference be seen only by looking inside the module, never through its public interface or its effect on another system?
5. `weak-test`: does an existing test already exercise this behaviour but assert too little, assert on a mock instead of the result, or assert something that holds either way? Name that test.
6. `behaviour-gap`: is a domain example or an edge case missing altogether, for instance the boundary value, the empty input, the error path?
7. `design-problem`: can the behaviour not be tested through the public interface without changing production code, because of tight coupling or a hidden dependency? Nothing is changed for this verdict; the loop opens an issue for the owner.

For `weak-test` and `behaviour-gap`, give the missing example in the words of the domain: the input, and what must come out or happen. The test will be written for that example and must hold through any refactoring that keeps the behaviour. Never ask for a test of how the code is built, and never describe the mutant as the thing to test.

Judge every listed mutant exactly once, by its `id`. Write a short review in prose first only if you have something to say beyond the verdicts, under 300 words. End with exactly one fenced `json` block, nothing after it:

```json
{"judgements": [
  {"id": "<id of the mutant>", "verdict": "behaviour-gap", "reason": "<one sentence>", "example": "<input and expected outcome, in domain words>", "test": "<path of the test file to add to or sharpen>"}
]}
```

`verdict` is one of `equivalent`, `tool-artefact`, `low-risk`, `internal-detail`, `weak-test`, `behaviour-gap`, `design-problem`. `reason` is always required; `example` and `test` are required for `weak-test` and `behaviour-gap` and left out otherwise.
