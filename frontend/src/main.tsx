import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
// Self-hosted fonts — @fontsource ships local woff2 + @font-face, bundled and
// served same-origin so the app starts offline and satisfies the CSP
// (default-src 'self'); never Google Fonts.
//
// Deliberately the per-SUBSET entry points, not the aggregate `600.css` etc.:
// the aggregates also declare cyrillic/greek/vietnamese @font-faces the five
// shipped locales never render, and their smallest files fall under Vite's
// 4 KB inline limit and get inlined as `data:` URIs — which `default-src
// 'self'` blocks (no `font-src` is set, by design). latin + latin-ext
// together cover all five locales (umlauts, accents, ß, œ).
import "@fontsource/inter/latin-600.css";
import "@fontsource/inter/latin-ext-600.css";
import "@fontsource/inter/latin-800.css";
import "@fontsource/inter/latin-ext-800.css";
import "@fontsource/jetbrains-mono/latin-400.css";
import "@fontsource/jetbrains-mono/latin-ext-400.css";
import "@fontsource/jetbrains-mono/latin-500.css";
import "@fontsource/jetbrains-mono/latin-ext-500.css";
import App from "./App";
import { createDiagnosticsJournal } from "./diagnostics/journal";
import { getLocale, resolveLocale, setLocale, subscribeLocale } from "./i18n";
import { readStoredLocale } from "./i18n/localeStorage";
import { ErrorBoundary } from "./ui/ErrorBoundary";
import { MobileView } from "./ui/MobileView";

// U3/KTD15 + U4/KTD17: resolve the UI locale once at startup — a stored
// choice from an earlier `LocaleSwitch` click wins first (R2's override),
// falling back to the browser's language list only when nothing was ever
// saved — and set `<html lang>` from it (screen readers, hyphenation). The
// manifest stays `de` — five manifest variants aren't worth it for install
// metadata alone.
const locale = readStoredLocale() ?? resolveLocale(navigator.languages);
setLocale(locale);
document.documentElement.lang = locale;

// U4/KTD17: keep `<html lang>` truthful across a RUNTIME switch too, not
// just at startup — without this, clicking `LocaleSwitch` would flip every
// piece of rendered text but leave `<html lang>` pointing at the old locale,
// which is exactly the "lies after the first click" bug KTD15 warns about.
// A `subscribeLocale` listener here (rather than, say, an effect inside
// `App`) keeps this DOM bookkeeping next to the OTHER place that already
// touches `document.documentElement.lang` (the startup line just above),
// instead of splitting one concern across two files.
subscribeLocale(() => {
  document.documentElement.lang = getLocale();
});

const rootElement = document.getElementById("root");
if (!rootElement) {
  throw new Error("#root element missing from index.html");
}

/**
 * Phone or work device? The decision happens exactly once, here, before the
 * first render, and fully separates the two views: `MobileView` is a
 * read-only page, `App` is the device — a phone gets no worker, no OPFS, no
 * microphone request, since `App` is never even mounted there.
 *
 * `min(width, height)` rather than `max-width`, so a rotated phone doesn't
 * jump to the device view mid-session; two separate `matchMedia` calls
 * rather than one `or`-media-query, since `((A) or (B))` is Media Queries
 * Level 4 and silently returns `matches: false` on older Safari.
 */
const PHONE_SHORT_EDGE_PX = 560;

const isPhone =
  window.matchMedia("(pointer: coarse)").matches &&
  Math.min(window.innerWidth, window.innerHeight) <= PHONE_SHORT_EDGE_PX;

// One journal instance, created above `ErrorBoundary` and `App` so the crash report carries it too.
const journal = createDiagnosticsJournal();

// Without an error boundary, a throw during render would empty the root into
// a blank page — indistinguishable from a crashed browser. Wraps BOTH views:
// a phone can render wrong too, and its whole job is to be readable.
createRoot(rootElement).render(
  <StrictMode>
    <ErrorBoundary journal={journal}>
      {isPhone ? <MobileView /> : <App journal={journal} />}
    </ErrorBoundary>
  </StrictMode>,
);
