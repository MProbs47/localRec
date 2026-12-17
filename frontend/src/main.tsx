import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
// Per-subset entry points, not the aggregates: those add unused scripts and inline small files as
// `data:` URIs, which `default-src 'self'` blocks (no `font-src` by design).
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

// U3/KTD15, U4/KTD17: a stored choice wins over the browser language list.
const locale = readStoredLocale() ?? resolveLocale(navigator.languages);
setLocale(locale);
document.documentElement.lang = locale;

// U4/KTD17: `<html lang>` must follow a runtime switch too (KTD15).
subscribeLocale(() => {
  document.documentElement.lang = getLocale();
});

const rootElement = document.getElementById("root");
if (!rootElement) {
  throw new Error("#root element missing from index.html");
}

// Decided once before first render: a phone never mounts `App` (no worker, OPFS or microphone).
// `min(width, height)` so rotation does not flip views; two `matchMedia` calls, as Level 4 `or` is false on old Safari.
const PHONE_SHORT_EDGE_PX = 560;

const isPhone =
  window.matchMedia("(pointer: coarse)").matches &&
  Math.min(window.innerWidth, window.innerHeight) <= PHONE_SHORT_EDGE_PX;

// One journal, created above `ErrorBoundary` (which wraps BOTH views: a phone can render wrong too) and `App`, so the crash report carries it.
const journal = createDiagnosticsJournal();

createRoot(rootElement).render(
  <StrictMode>
    <ErrorBoundary journal={journal}>
      {isPhone ? <MobileView /> : <App journal={journal} />}
    </ErrorBoundary>
  </StrictMode>,
);
