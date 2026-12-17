// R12: the shipped reader carries no binary and makes no network call, checked against the installed
// package and the emitted chunk. Pure (text in, problems out), so the build guard and tests share it (ADR-0011).

export const READER_PACKAGE = "mediabunny";

// Any occurrence means the dependency changed shape; `fetch` is handled separately. `serviceWorker` is
// deliberately absent: `appShellCache.ts` uses it in the same chunk (the package scan still catches a registration).
export const FORBIDDEN_NETWORK_APIS = [
  "XMLHttpRequest",
  "EventSource",
  "WebSocket",
  "importScripts",
  "sendBeacon",
  "RTCPeerConnection",
  "RTCDataChannel",
] as const;

// Exact set, not a ban: the pinned version spawns workers only on its video/mux path, which
// `src/audio/fileRangeReader.ts` never reaches. A new module on the read path that spawns one must fail the build.
export const MODULES_THAT_SPAWN_WORKERS = ["media-sink", "media-source", "misc"] as const;

// Exact set: the URL source reads `this._options.fetchFn ?? fetch`, which no `fetch(` search finds, and an
// identifier match hits unrelated strings. `source` is URL-backed and unreached (this app builds a `BlobSource`);
// the others are one log string or comment each.
export const MODULES_THAT_MENTION_FETCH = ["isobmff-demuxer", "misc", "sample", "source"] as const;

export interface ScannedFile {
  path: string;
  text: string;
}

export function moduleName(path: string): string {
  const base = path.split("/").pop() ?? path;
  return base.replace(/\.(mjs|cjs|js)$/, "");
}

function compareModuleLists(
  files: readonly ScannedFile[],
  pattern: RegExp,
  expectedModules: readonly string[],
): { expected: string[]; found: string[]; matches: boolean } {
  const found = [
    ...new Set(
      files.filter((file) => pattern.test(file.text)).map((file) => moduleName(file.path)),
    ),
  ].sort();
  const expected = [...expectedModules].sort();
  return { expected, found, matches: found.join(",") === expected.join(",") };
}

// `files` are the ESM modules under `dist/modules`; `.d.ts` is excluded (types, and their prose trips every rule).
export function checkReaderPackage(
  files: readonly ScannedFile[],
  binaries: readonly string[],
): string[] {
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
        "in the precached app bundle — a .wasm is a separate asset to fetch, which is precisely what " +
        "the AC-3 decoder was declined for.",
    );
  }

  for (const file of files) {
    for (const api of FORBIDDEN_NETWORK_APIS) {
      if (file.text.includes(api)) {
        problems.push(
          `${READER_PACKAGE}/${file.path} references ${api}. A demuxer reading from a Blob needs no network ` +
            "API; this means the dependency changed shape and the offline promise needs re-checking.",
        );
      }
    }
  }

  const fetchModules = compareModuleLists(files, /\bfetch\b/, MODULES_THAT_MENTION_FETCH);
  if (!fetchModules.matches) {
    problems.push(
      `${READER_PACKAGE}'s modules mentioning \`fetch\` changed: expected [${fetchModules.expected.join(", ")}], ` +
        `found [${fetchModules.found.join(", ")}]. Read what changed before updating this list — R12 rests on ` +
        "the shipped reader making no network call, and this set is what notices a version bump that starts making one.",
    );
  }

  const workerModules = compareModuleLists(files, /\bnew Worker\b/, MODULES_THAT_SPAWN_WORKERS);
  if (!workerModules.matches) {
    problems.push(
      `${READER_PACKAGE}'s modules constructing a \`Worker\` changed: expected [${workerModules.expected.join(", ")}], ` +
        `found [${workerModules.found.join(", ")}]. Read what changed before updating this list — the modules ` +
        "reachable from this app's audio read path are supposed to spawn no worker at all, and this set is " +
        "what notices a version bump that adds one where the read path could reach it.",
    );
  }

  return problems;
}

// Strings only in `source.js`'s URL-backed `Source`, verbatim from the pinned version; minifiers keep string
// contents, so their presence in the emitted chunk means tree-shaking regressed or the URL source was reached.
export const URL_SOURCE_LITERALS = [
  "options.fetchFn, when provided, must be a function.",
  "Missing HTTP response body stream.",
] as const;

// Scans the emitted chunk (what did ship). `fetch(` is not checked: the chunk also holds the app's own model fetch.
export function checkEmittedReaderChunk(chunkPath: string, code: string): string[] {
  const forbiddenApiProblems = FORBIDDEN_NETWORK_APIS.filter((api) => code.includes(api)).map(
    (api) =>
      `${chunkPath} — the chunk carrying the reader — references ${api}. ` +
      "Nothing in the app shell used one before; this is either a new dependency behaviour or a new import.",
  );

  const urlSourceProblems = URL_SOURCE_LITERALS.filter((literal) => code.includes(literal)).map(
    (literal) =>
      `${chunkPath} — the chunk carrying the reader — contains ${JSON.stringify(literal)}, a string that lives ` +
      `only in ${READER_PACKAGE}'s URL-backed source. That code is supposed to be unreached and tree-shaken ` +
      "out because this app only ever constructs a BlobSource; its presence means either the reader started " +
      'reaching it or tree-shaking regressed — either way, the "no network call" half of R12 needs a person to look again.',
  );

  return [...forbiddenApiProblems, ...urlSourceProblems];
}

// R11: the precache works by exclusion (`globIgnores`), so nothing else states the reader is in the shell.
export function checkReaderIsPrecached(serviceWorkerCode: string, chunkPath: string): string[] {
  return serviceWorkerCode.includes(chunkPath)
    ? []
    : [
        `${chunkPath} carries the reader but is not in the service worker's precache manifest. ` +
          "R11 rests on the reader arriving with the app shell — without it, an import would need the network on a first load.",
      ];
}
