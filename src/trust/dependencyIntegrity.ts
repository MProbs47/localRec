/**
 * R12, made enforceable rather than asserted: **the shipped reader carries no
 * binary and makes no network call**, checked at build time against the package
 * that actually ships and the artifact that is actually emitted.
 *
 * **Why this is not the CSP drift test's job.** `csp.test.ts` compares the
 * policy strings in `csp.ts`, `index.html` and `public/_headers` against each
 * other — it says so in its own comment. It therefore cannot notice a
 * dependency that starts fetching: the policy would be unchanged and the fetch
 * would simply be blocked at runtime, on a user's device, offline, which is
 * exactly where nobody is watching. The two checks stay separate and answer
 * different questions.
 *
 * **Why the version bump is the threat, not the current version.** Mediabunny
 * is vigorously maintained and moves fast. The version is pinned, but a pin is
 * only as good as what happens when someone raises it. These scans are what
 * makes R12 survive that moment without a human having read the changelog.
 *
 * Everything here is pure — text in, problems out — so the same functions run
 * inside the build guard (`vite.config.ts`) and inside the test suite against
 * the real installed package.
 */

/** The package whose shipped contents R12 constrains. Pinned in `package.json`. */
export const READER_PACKAGE = 'mediabunny';

/**
 * Network APIs that must not appear in the reader's shipped code at all. A
 * media demuxer that reads from a `Blob` has no business with any of them, so
 * a single occurrence means the dependency changed shape and the offline
 * promise needs re-checking by a person.
 *
 * `fetch` is handled separately (see `MODULES_THAT_MENTION_FETCH`): the package
 * does ship URL-backed sources, which this app never constructs.
 *
 * Widened from the original four (`XMLHttpRequest`, `EventSource`,
 * `WebSocket`, `importScripts`) after a review pointed out they don't cover
 * every way code can reach the network or bring in more code to run:
 *  - `sendBeacon` — fires a one-way network request that survives page
 *    unload; the fire-and-forget shape a telemetry call would use.
 *  - `RTCPeerConnection` / `RTCDataChannel` — a peer-to-peer network channel
 *    that doesn't even need a server in the CSP's `connect-src` allowlist,
 *    which is exactly what would make it dangerous here.
 *
 * `serviceWorker` was considered and DELIBERATELY LEFT OUT, on evidence
 * rather than the symmetry that made the other three look obvious. Before
 * adding it, the emitted app-shell chunk was grepped, and it already
 * contains the identifier: `src/storage/appShellCache.ts` reads
 * `navigator.serviceWorker` to enumerate this app's OWN registrations for
 * cache housekeeping, and that code lands in the very same chunk the reader
 * is bundled into (`checkEmittedReaderChunk` cannot tell the two apart, the
 * same shape of problem `fetch` already has). Adding `serviceWorker` here
 * would fail every build on this app's own legitimate code, not on anything
 * mediabunny does — a false positive that would make someone weaken this
 * list instead of trusting it. If mediabunny ever starts registering a
 * service worker of its own, `checkReaderPackage`'s scan of the PACKAGE
 * (which contains no `serviceWorker` reference at all today) still catches
 * it; only the emitted-chunk half is unsafe to extend this way.
 */
export const FORBIDDEN_NETWORK_APIS = [
  'XMLHttpRequest',
  'EventSource',
  'WebSocket',
  'importScripts',
  'sendBeacon',
  'RTCPeerConnection',
  'RTCDataChannel',
] as const;

/**
 * Modules that construct a real `Worker` thread, as an EXACT set — the same
 * discipline as `MODULES_THAT_MENTION_FETCH`, applied to a different
 * capability. `Worker` isn't a network primitive, so it doesn't belong in
 * `FORBIDDEN_NETWORK_APIS`, but spawning one is still a way to run more code
 * than the reader shipped, and R12's "no binary, no network call" promise is
 * only as good as knowing where all the code that runs actually lives.
 *
 * Checked before adding this at all: does the pinned version spawn a Worker
 * anywhere reachable from this app's usage? It does, but only on mediabunny's
 * VIDEO path, which `src/audio/fileRangeReader.ts` never reaches — it only
 * imports `Input`, `BlobSource`, `AudioSampleSink` and `ALL_FORMATS`, never
 * any `*Source` class used for writing output:
 *  - `media-sink` — `ColorAlphaMerger`, used by `VideoSampleSink`/`CanvasSink`
 *    to merge a video frame's color and alpha channels on the CPU. Nothing an
 *    audio-only read path calls.
 *  - `media-source` — `ColorAlphaSplitter` and every `*Source` class
 *    (`VideoSampleSource`, `CanvasSource`, …) exist to feed an `Output`, i.e.
 *    to MUX new media. This app never constructs an `Output`.
 *  - `misc` — defines `setTimeoutUnthrottled`/`setIntervalUnthrottled`, a
 *    generic helper that spins up a worker to dodge background-tab timer
 *    throttling. Grepping the package shows the ONLY caller is `media-source`
 *    — so even though `misc` is reached (it already appears in
 *    `MODULES_THAT_MENTION_FETCH` for its retry log), this particular export
 *    is dead code from here for the same reason `media-source` itself is.
 *
 * An exact set, not a blanket ban, because banning `Worker` outright would be
 * false today: the pinned version already does this, harmlessly, on a path
 * this app cannot reach. Pinning WHICH modules do it means a version bump
 * that starts spawning a worker from a NEW module — `source.js`, a demuxer,
 * anywhere on the read path — fails the build instead of silently adding a
 * code-execution surface nobody signed off on.
 */
export const MODULES_THAT_SPAWN_WORKERS = ['media-sink', 'media-source', 'misc'] as const;

/**
 * The modules that may mention `fetch`, as an EXACT set — not a
 * pattern-and-exemptions heuristic, which is what a first attempt at this used
 * and what quietly failed: the real reference in the URL source reads
 * `this._options.fetchFn ?? fetch`, which no `fetch(` search finds. Matching
 * the identifier instead then hit a retry LOG STRING and a code COMMENT in two
 * unrelated modules, so a substring rule is either blind or noisy.
 *
 * An exact set is neither. It says what is true of the pinned version, and any
 * change to it — a new module reaching for the network, or an old one dropping
 * it — fails the build and makes somebody look. That is precisely the job:
 * mediabunny moves fast, and this exists so a version bump cannot break R12
 * without a human noticing.
 *
 * Why each of the three is benign at the pinned version:
 *  - `source` — the URL-backed `Source` implementations. This app constructs a
 *    `BlobSource` and nothing else, so that code is unreached and tree-shaken.
 *  - `misc` — one retry log string ("Retrying failed fetch").
 *  - `sample` — one code comment about extracting a single plane.
 *  - `isobmff-demuxer` — one code comment about reading aux info.
 *
 * The last of those is why this is an exact set and not a hand-maintained
 * hunch: it sits a directory deeper than the others and a manual grep missed
 * it. The scan did not.
 */
export const MODULES_THAT_MENTION_FETCH = ['isobmff-demuxer', 'misc', 'sample', 'source'] as const;

/** One scanned file: a path relative to the package root, POSIX separators, plus its text. */
export interface ScannedFile {
  path: string;
  text: string;
}

/** Strips directories and the extension, so `dist/modules/src/source.js` → `source`. */
export function moduleName(path: string): string {
  const base = path.split('/').pop() ?? path;
  return base.replace(/\.(mjs|cjs|js)$/, '');
}

/**
 * Checks the reader package as installed. `files` should be the package's
 * executable modules — the ESM under `dist/modules`, which is what the bundler
 * actually consumes; `.d.ts` declarations are excluded because they are types,
 * never run, and their prose trips every substring rule. `binaries` lists any
 * `.wasm` found anywhere under the package.
 *
 * Returns human-readable problems; empty means the package still satisfies R12.
 */
export function checkReaderPackage(files: readonly ScannedFile[], binaries: readonly string[]): string[] {
  const problems: string[] = [];

  if (files.length === 0) {
    problems.push(
      `${READER_PACKAGE} appears not to be installed — the R12 scan cannot confirm anything about a package it cannot read.`,
    );
    return problems;
  }

  for (const binary of binaries) {
    problems.push(
      `${READER_PACKAGE} ships a binary: ${binary}. R11/R12 rest on the reader being ordinary JavaScript ` +
        'in the precached app bundle — a .wasm is a separate asset to fetch, which is precisely what ' +
        'the AC-3 decoder was declined for.',
    );
  }

  for (const file of files) {
    for (const api of FORBIDDEN_NETWORK_APIS) {
      if (file.text.includes(api)) {
        problems.push(
          `${READER_PACKAGE}/${file.path} references ${api}. A demuxer reading from a Blob needs no network ` +
            'API; this means the dependency changed shape and the offline promise needs re-checking.',
        );
      }
    }
  }

  const mentioningFetch = [
    ...new Set(files.filter((file) => /\bfetch\b/.test(file.text)).map((file) => moduleName(file.path))),
  ].sort();
  const expected = [...MODULES_THAT_MENTION_FETCH].sort();
  if (mentioningFetch.join(',') !== expected.join(',')) {
    problems.push(
      `${READER_PACKAGE}'s modules mentioning \`fetch\` changed: expected [${expected.join(', ')}], ` +
        `found [${mentioningFetch.join(', ')}]. Read what changed before updating this list — R12 rests on ` +
        'the shipped reader making no network call, and this set is what notices a version bump that starts making one.',
    );
  }

  const spawningWorkers = [
    ...new Set(files.filter((file) => /\bnew Worker\b/.test(file.text)).map((file) => moduleName(file.path))),
  ].sort();
  const expectedWorkers = [...MODULES_THAT_SPAWN_WORKERS].sort();
  if (spawningWorkers.join(',') !== expectedWorkers.join(',')) {
    problems.push(
      `${READER_PACKAGE}'s modules constructing a \`Worker\` changed: expected [${expectedWorkers.join(', ')}], ` +
        `found [${spawningWorkers.join(', ')}]. Read what changed before updating this list — the modules ` +
        "reachable from this app's audio read path are supposed to spawn no worker at all, and this set is " +
        'what notices a version bump that adds one where the read path could reach it.',
    );
  }

  return problems;
}

/**
 * String literals that live ONLY inside `source.js`'s URL-backed `Source`
 * implementations — the code path `MODULES_THAT_MENTION_FETCH`'s comment on
 * `source` claims is "unreached and tree-shaken" because this app only ever
 * constructs a `BlobSource`. That claim used to be exactly that: a claim, in
 * a comment, never checked against the artifact that actually ships. Nothing
 * stopped a future refactor from accidentally pulling in the URL source
 * (e.g. a helper import that drags the whole module along) while every
 * scanner above kept passing, because they scan the PACKAGE, not the bundle
 * the bundler actually produced.
 *
 * Verified present, verbatim, in the pinned
 * `node_modules/mediabunny/dist/modules/src/source.js`:
 *  - `throw new TypeError('options.fetchFn, when provided, must be a function.')`
 *  - `throw new Error('Missing HTTP response body stream. The used fetch
 *    function must provide the response body as a' + ' ReadableStream.')`
 *
 * Both are error messages a caller would only ever see from a `Source` that
 * takes a URL and an optional custom `fetchFn` — nothing a `BlobSource`
 * touches. Minifiers rename identifiers freely but never rewrite the
 * CONTENTS of a string literal, so these survive a production build byte for
 * byte and are safe to grep for in the minified, emitted chunk. Their
 * presence there is unambiguous: either the reader started reaching the URL
 * source, or tree-shaking regressed, and either way the "unreached" half of
 * the claim above stopped being true.
 */
export const URL_SOURCE_LITERALS = [
  'options.fetchFn, when provided, must be a function.',
  'Missing HTTP response body stream.',
] as const;

/**
 * Checks the EMITTED artifact — the chunk the reader was actually bundled into.
 * The package scan above says what could ship; this says what did.
 *
 * `fetch(` is deliberately NOT checked here: the chunk also carries the app's
 * own code, which legitimately fetches models. The forbidden APIs below appear
 * nowhere in the app shell today, so their absence is a real property of the
 * artifact rather than a hopeful one.
 *
 * `URL_SOURCE_LITERALS` is what makes the tree-shaking half of that claim a
 * checked property of the artifact rather than an assertion in a comment: it
 * targets exactly the code `fetch(` cannot rule out, without re-triggering on
 * the app's own legitimate `fetch` call.
 */
export function checkEmittedReaderChunk(chunkPath: string, code: string): string[] {
  const forbiddenApiProblems = FORBIDDEN_NETWORK_APIS.filter((api) => code.includes(api)).map(
    (api) =>
      `${chunkPath} — the chunk carrying the reader — references ${api}. ` +
      'Nothing in the app shell used one before; this is either a new dependency behaviour or a new import.',
  );

  const urlSourceProblems = URL_SOURCE_LITERALS.filter((literal) => code.includes(literal)).map(
    (literal) =>
      `${chunkPath} — the chunk carrying the reader — contains ${JSON.stringify(literal)}, a string that lives ` +
      `only in ${READER_PACKAGE}'s URL-backed source. That code is supposed to be unreached and tree-shaken ` +
      'out because this app only ever constructs a BlobSource; its presence means either the reader started ' +
      'reaching it or tree-shaking regressed — either way, the "no network call" half of R12 needs a person to look again.',
  );

  return [...forbiddenApiProblems, ...urlSourceProblems];
}

/**
 * Confirms the chunk carrying the reader is in the service worker's precache
 * manifest. This is what ties R11 ("an import works offline, including on a
 * first load") to the artifact: the precache config works by EXCLUSION
 * (`globIgnores` for models and WASM), so nothing else states that a newly
 * added dependency's code is in the shell.
 */
export function checkReaderIsPrecached(serviceWorkerCode: string, chunkPath: string): string[] {
  return serviceWorkerCode.includes(chunkPath)
    ? []
    : [
        `${chunkPath} carries the reader but is not in the service worker's precache manifest. ` +
          'R11 rests on the reader arriving with the app shell — without it, an import would need the network on a first load.',
      ];
}
