// KTD-E3 completeness guard: TypeScript keeps the five tables' key sets equal, but nothing else forces
// a `problem.<CODE>` key to exist for a new `ProblemCode`; without this it would silently fall back.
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

// Word-identical reuse of an existing key per locale (KTD-E2); `APP_CRASHED` is the one pair still standing.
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
