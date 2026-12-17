REVIEWER: spec

Review the change on ONE axis, Spec: does the code do what the ticket below asks, no less and no more? A requirement counts as met only when a test would fail without it.

The ticket's own criteria decide the scope. Its parent spec and the quality goals and constraints in `docs/architecture.md` are context: behaviour that contradicts them is a finding under (b) or (c). Acceptance criteria marked as an owner step or owner test are out of scope.

Report:

- (a) requirements of the ticket that are missing or only partly implemented;
- (b) behaviour in the diff that the ticket did not ask for;
- (c) requirements that look implemented but where the implementation or its test is wrong, including tests that cannot fail;
- (d) tests that existed before the change and that the diff deleted or weakened (a looser assertion, a narrower input, a mock in place of the real thing) without the ticket asking for that behaviour to change. Check them with `git diff <fixed point> HEAD` on the test files.

Quote the ticket line for each finding and name file and line in the code. Under 400 words; with nothing to report, say so in one line.

End with exactly one last line, nothing after it: `VERDICT: CLEAN` when you have no finding, otherwise `VERDICT: FINDINGS`.
