// React-free and DOM-free (KTD1): `vitest.setup.ts` imports this transitively and is typechecked without `lib: DOM`; `useLocale` lives apart for that reason.

import type { Locale } from "./locale";
import { getLocale, resolveLocale, setLocale, subscribeLocale } from "./locale";
import { de } from "./strings.de";
import { en } from "./strings.en";
import { es } from "./strings.es";
import { fr } from "./strings.fr";
import { it } from "./strings.it";

export type { Locale };
export { getLocale, resolveLocale, setLocale, subscribeLocale };

// Derived from the canonical `en` table (KTD2); the other tables are checked against it by their `Record<StringKey, string>` type.
export type StringKey = keyof typeof en;

type StringTable = Record<StringKey, string>;

// Every locale ships in the bundle (no lazy loading); a missing or extra key is a compile error (KTD2).
const TABLES: Record<Locale, StringTable> = {
  de,
  en,
  it,
  fr,
  es,
};

// An unmatched placeholder stays as-is and never throws; every occurrence of a matched one is replaced.
export function interpolate(template: string, params?: Record<string, string | number>): string {
  if (!params) return template;
  let result = template;
  for (const [name, value] of Object.entries(params)) {
    result = result.split(`{${name}}`).join(String(value));
  }
  return result;
}

// No ICU, no plurals, no nested keys (KTD1, KTD3).
export function t(key: StringKey, params?: Record<string, string | number>): string {
  return interpolate(TABLES[getLocale()][key], params);
}
