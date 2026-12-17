/**
 * The i18n half of KTD-E3's completeness guard: every `ProblemCode` from
 * `problem.ts` needs a `problem.<CODE>` key in all five locales. TypeScript
 * already enforces that the five string tables carry the SAME key set
 * (`StringKey = keyof typeof en`, `Record<StringKey, string>` on the rest) —
 * but that alone would let a new `ProblemCode` go untranslated forever, since
 * nothing forces a `problem.*` key to exist for it in the first place. This
 * test is what turns that gap into a red suite instead of a silent
 * production fallback.
 *
 * The second half — the deliberate word-identical reuse pairs the ticket
 * names (e.g. `problem.APP_CRASHED` === `errorBoundary.headline`) — is
 * table-driven so a later drive-by edit of either side fails loud, per
 * locale.
 */
import { describe, expect, it } from "vitest";
import { PROBLEM_CODES } from "../diagnostics/problem";
import type { StringKey } from "../i18n/index";
import { de } from "../i18n/strings.de";
import { en } from "../i18n/strings.en";
import { es } from "../i18n/strings.es";
import { fr } from "../i18n/strings.fr";
import { it as itStrings } from "../i18n/strings.it";

const TABLES: Record<string, Record<StringKey, string>> = { de, en, it: itStrings, fr, es };

describe("problem.<CODE> exists and is non-empty, for every code and every locale (KTD-E3)", () => {
  for (const code of PROBLEM_CODES) {
    const key = `problem.${code}` as unknown as StringKey;
    for (const [locale, table] of Object.entries(TABLES)) {
      it(`problem.${code} — ${locale}`, () => {
        expect(typeof table[key]).toBe("string");
        expect((table[key] as string).length).toBeGreaterThan(0);
      });
    }
  }
});

/**
 * The reuse mappings KTD-E2/the ticket brief name explicitly: word-identical
 * to today's text, copied from each locale's own existing key. Most of the
 * original pairs reused now-deleted `error.*`/`meeting.*`/`runStatus.*` keys
 * (dead i18n keys removed once their only callers went away) and were
 * removed along with them; `problem.APP_CRASHED` is the one still standing.
 */
const REUSE_PAIRS: ReadonlyArray<{ problemKey: StringKey; sourceKey: StringKey }> = [
  { problemKey: "problem.APP_CRASHED" as StringKey, sourceKey: "errorBoundary.headline" },
];

describe("word-identical reuse pairs, per locale", () => {
  for (const { problemKey, sourceKey } of REUSE_PAIRS) {
    for (const [locale, table] of Object.entries(TABLES)) {
      it(`${problemKey} === ${sourceKey} — ${locale}`, () => {
        expect(table[problemKey]).toBe(table[sourceKey]);
      });
    }
  }
});
