/**
 * React binding for the locale store: components need to re-render when
 * the user changes the locale at runtime, which a plain `getLocale()` read
 * wouldn't do. Kept in its own file (not `index.ts`) purely because it
 * imports React — `index.ts`/`locale.ts` must stay React-free/DOM-free (see
 * their doc comments).
 */
import { useSyncExternalStore } from "react";
import { getLocale, subscribeLocale } from "./locale";
import type { Locale } from "./locale";

/** Reactive read of the active UI locale; re-renders the calling component on every real `setLocale` change. */
export function useLocale(): Locale {
  return useSyncExternalStore(subscribeLocale, getLocale, getLocale);
}
