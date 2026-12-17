REVIEWER: standards

Review the change on ONE axis, Standards: does the code follow this repo's documented coding standards?

Read `code-review/SKILL.md` in the skill files folder named below and act as the Standards sub-agent it describes, with that skill's smell baseline. The standards sources are every file that documents how code is written: `AGENTS.md`, `docs/architecture.md`, `GLOSSARY.md`, `docs/adr/`, `CONTRIBUTING.md` if present. Code that departs from the building blocks, seams or solution strategy (sections 4, 5 and 8 of `docs/architecture.md`) is a hard violation. Skip whatever tooling already enforces: `just check` is green for this change. A new entry in `docs/shape-exceptions.toml` is a finding unless its reason shows that splitting or trimming the file would make the code worse.

Per finding: file and line, the documented rule (file and rule) or the smell, the quoted hunk, and whether it is a hard violation or a judgement call. Under 400 words; with nothing to report, say so in one line.

End with exactly one last line, nothing after it: `VERDICT: CLEAN` when you have no finding, otherwise `VERDICT: FINDINGS`.
