import { appendFileSync } from "node:fs";

// A slow test that cannot reach its service (no stack, no key) never skips itself:
// it ends with `return notRun("reason")`, and `just check-slow` then reports "not run" (77).
export function notRun(reason: string): void {
  const marker = process.env.SLOW_NOT_RUN_FILE;
  if (!marker) {
    throw new Error(`not run: ${reason} (run the slow tests through \`just check-slow\`)`);
  }
  appendFileSync(marker, `${reason}\n`);
}
