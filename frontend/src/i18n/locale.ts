// DOM-free on purpose (KTD1/KTD3): `vitest.setup.ts` imports `setLocale` and is typechecked under
// `tsconfig.node.json` with `lib: ES2022` only, so no `navigator`/`window`/`localStorage` here; `main.tsx` passes tags in.

export const SUPPORTED = ["de", "en", "it", "fr", "es"] as const;
export type Locale = (typeof SUPPORTED)[number];

const SUPPORTED_SET: ReadonlySet<string> = new Set(SUPPORTED);

// First entry whose primary subtag (`de-CH` -> `de`) is supported, else `en`; a malformed tag is skipped, never fatal.
export function resolveLocale(langs: readonly string[] | null | undefined): Locale {
  for (const tag of langs ?? []) {
    const primary = tag.split("-")[0]?.toLowerCase();
    if (primary && SUPPORTED_SET.has(primary)) return primary as Locale;
  }
  return "en";
}

type Listener = () => void;

// Module-level store, no class: one active locale app-wide, no second caller (YAGNI).
let currentLocale: Locale = "en";
const listeners = new Set<Listener>();

export function getLocale(): Locale {
  return currentLocale;
}

// Notifies only on an actual change.
export function setLocale(locale: Locale): void {
  if (locale === currentLocale) return;
  currentLocale = locale;
  for (const listener of listeners) listener();
}

export function subscribeLocale(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
