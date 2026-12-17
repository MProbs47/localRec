# ADR-0011: Trust boundaries are enforced by tests and build scans, not by comments

- **Status**: accepted
- **Date**: 2026-12-17

## Context and decision

"Nothing leaves the device" must be technically blocked after the one-time model download, not only promised.
Three boundaries hold it, each checked mechanically. The code sits in `frontend/src/trust/`; the CSP constants
in `frontend/src/trust/csp.ts` (KTD9).

**Content-Security-Policy.** `csp.ts` is the single source of truth. `index.html` (meta tag) and
`public/_headers` (HTTP header) are static files that cannot import it, so both are hand-written to match and
`csp.test.ts` fails the build when they drift. `connect-src` is locked to the documented Hugging Face hosts.
Hugging Face's large-file storage (Xet) redirects weights to regional hosts under `hf.co` (for example
`us.aws.cdn.hf.co`), not the older `cdn-lfs*.huggingface.co` hosts, so a single `https://*.hf.co` wildcard is
the region-agnostic allowance, still scoped to HF-owned origins and models only. These are the only allowed
third-party origins; KTD12 (a same-origin model host) removes the list. `script-src` carries two allowances that
look alarming: `'wasm-unsafe-eval'`, because the ONNX Runtime WASM backend needs it even on the WebGPU path
(that path is a WASM build), and `blob:`, because ONNX Runtime fetches its WASM glue `.mjs`, wraps it in a
`Blob` and dynamic-imports the `blob:` URL, which `script-src` governs. Without `blob:` the engine cannot start
at all ("The model could not be loaded"). What it permits is executing Blobs this origin created; with
`default-src 'self'`, no user-supplied HTML and `object-src 'none'` there is no path to author one, and
`worker-src` already had to allow `blob:` for the same library. A Worker takes its CSP from the headers of its
own script response, never from the page's meta tag, so `vite preview` sends `CSP_HEADER_STRING` for real.
`frame-ancestors` is header-only (browsers ignore it in a meta tag), never in `index.html`.

**Fonts (`main.tsx`).** Self-hosted `@fontsource` files, bundled and served same-origin so the app starts
offline and satisfies the CSP; never Google Fonts. The `latin` and `latin-ext` subsets together cover all five
locales. The web manifest stays `de`: five manifest variants are not worth it for install metadata alone.

**Dependency integrity (R12).** The shipped reader (`mediabunny`, version pinned) carries no binary and makes no
network call, checked at build time against the installed package and the emitted chunk
(`dependencyIntegrity.ts`, pure functions shared by the build guard in `vite.config.ts` and the tests). This is
not the CSP drift test's job: that test compares policy strings and cannot notice a dependency that starts
fetching, which would only be blocked at runtime on an offline user's device. The threat is the version bump,
not the current version: a pin is only as good as what happens when someone raises it. Forbidden network APIs
were widened beyond `XMLHttpRequest`, `EventSource`, `WebSocket` and `importScripts` by `sendBeacon` (a one-way
request that survives unload) and `RTCPeerConnection`/`RTCDataChannel` (a peer channel that needs no `connect-src`
entry). `serviceWorker` is deliberately left out of the emitted-chunk scan, because `appShellCache.ts` uses it
and lands in the same chunk. The modules that mention `fetch` (`isobmff-demuxer`, `misc`, `sample`, `source`)
and the modules that construct a `Worker` (`media-sink`, `media-source`, `misc`) are each pinned as an exact set,
so a version bump that adds one fails the build and makes somebody look; the pinned version's Worker use is on
its video and muxing path, which `src/audio/fileRangeReader.ts` never reaches. Two string literals that live only
in the URL-backed `Source` (`URL_SOURCE_LITERALS`) are searched in the emitted chunk, which turns "unreached and
tree-shaken" into a checked property (minifiers never rewrite string contents). `checkReaderIsPrecached` ties
R11 (an import works offline, including on a first load) to the artifact, since the precache works by exclusion
(`globIgnores`).

**i18n boundary.** `src/session/`, `src/engine/` and `src/diagnostics/` speak no i18n: a `Problem` carries a
`code`, never localised copy, and `t()` lives only in the UI. The report in `diagnostics/report.ts` is support
text, English whatever the UI locale. The check is an exact allowlist (`ALLOWED_I18N_IMPORTERS`): a new import
fails the build and so does a removed legacy import. The two entries are `src/session/postHocRun.ts` (`t()`
labels a transcript gap marker, which is transcript content) and `src/engine/engine.ts` (legacy UI copy, named
instead of silently allowed). The i18n core itself (`i18n/index.ts`, `i18n/locale.ts`) stays DOM-free because
`vitest.setup.ts` imports it and is typechecked under `tsconfig.node.json` with `lib: ES2022` only; the browser
language is read in `main.tsx` and handed in.

## Rejected alternatives

- **Generating the CSP files at build time**: YAGNI for a two-file, rarely changing policy; the drift test is enough.
- **A pattern-and-exemptions heuristic for `fetch`**: the real reference reads `this._options.fetchFn ?? fetch`,
  which no `fetch(` search finds, and matching the identifier hits a retry log string and a comment in unrelated
  modules, so such a rule is either blind or noisy.
- **A blanket ban on `Worker`**: false today, since the pinned version already spawns one, harmlessly, on a path
  this app cannot reach.
- **A blanket ban on `i18n` imports**: the two named exceptions exist; an exact set also catches a removed one.

## Enforced by

`csp.test.ts` (drift between `csp.ts`, `index.html` and `public/_headers`), `dependencyIntegrity.test.ts` and the
build guard in `vite.config.ts`, `i18nBoundary.test.ts`, and `problemKeys.test.ts` (every `ProblemCode` has a
`problem.<CODE>` key in all five locales).

## Measure

None recorded in the code.
