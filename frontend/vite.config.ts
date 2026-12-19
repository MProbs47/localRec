import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { VitePWA, type VitePWAOptions } from "vite-plugin-pwa";
import { CSP_HEADER_STRING } from "./src/trust/csp";
import {
  checkEmittedReaderChunk,
  checkReaderIsPrecached,
  checkReaderPackage,
  READER_PACKAGE,
  type ScannedFile,
} from "./src/trust/dependencyIntegrity";

/**
 * `vite-plugin-pwa` options, exported by name so tests can assert on the
 * config's shape (globIgnores, precache limit) without running a real build
 * (U1 test scenario 1). Importing this constant alone must not construct
 * the plugin or touch the filesystem — see `VitePWA(pwaOptions)` below for
 * the only place the plugin is actually instantiated.
 *
 * `generateSW` (the default strategy) precaches the App Shell. The Whisper
 * model (~1.5 GB, KTD5) is NEVER part of that: it's fetched at runtime by
 * the app itself (transformers.js' own Cache API bucket, not OPFS), not through the build's asset pipeline. These
 * `globIgnores` are a defensive backstop in case a model-shaped file ever
 * ends up under `public/` or the build output by mistake — Workbox's
 * `maximumFileSizeToCacheInBytes` default (2 MiB) is deliberately left
 * untouched so such a file would fail the precache build loudly instead of
 * silently ballooning the service worker cache.
 *
 * `**\/*.wasm` (added in U4, once `App.tsx` first pulled `transcription.worker.ts`
 * — and with it `@huggingface/transformers`'s `onnxruntime-web` dependency —
 * into a real build graph reachable from `index.html`): ONNX Runtime Web
 * ships a multi-MB WASM backend binary as a static asset. Vite resolves the
 * `new URL('ort-wasm-…​.wasm', import.meta.url)` reference inside
 * transformers.js at build time and emits it same-origin under
 * `assets/` (~23 MB, content-hashed) — so the CSP (`script-src 'self'`,
 * `connect-src 'self' …`) is satisfied without any CDN. It is even needed on
 * the WebGPU path (KTD10): onnxruntime's WebGPU execution provider is the
 * JSEP/asyncify WASM build, not a pure-JS backend. It stays out of the
 * precache (same "large runtime binary, not app-shell code" category as the
 * model, and it would blow Workbox's 2 MiB precache limit) — but, unlike the
 * model, it is NOT stored in transformers.js' own browser-Cache-API bucket,
 * so without the `runtimeCaching` rule below the service worker would have no
 * copy of it and the very first offline reload would fail to instantiate ONNX
 * Runtime — i.e. transcription would break in exactly the airplane-mode
 * scenario this app is built to prove. `runtimeCaching` (CacheFirst)
 * is the lean fix: the content-hashed, immutable WASM is cached the first
 * time it is fetched (during the one online first-run model load), then served
 * from cache forever after — including offline (the `runtimeCaching` rule
 * just below).
 *
 * **The "one online first load" caveat is narrower than it used to be** (plan
 * 011, R11). It applies to the models and to the ONNX Runtime WASM above, and
 * to nothing else: IMPORTING A FILE no longer depends on any of it. The ranged
 * reader is ordinary JavaScript in the precached app shell — no binary to
 * fetch, no asset path a library could resolve against a CDN — so an import
 * works offline from the very first load. `checkReaderIntegrity` below is what
 * keeps that true across a dependency bump instead of merely asserting it.
 */
export const pwaOptions: Partial<VitePWAOptions> = {
  registerType: "autoUpdate",
  // public/manifest.webmanifest is hand-authored (installability, KTD8);
  // the plugin must not generate or inject a second one.
  manifest: false,
  workbox: {
    globIgnores: ["**/*.onnx", "**/*.onnx_data", "**/*.onnx.data", "**/models/**", "**/*.wasm"],
    runtimeCaching: [
      {
        // The onnxruntime-web WASM backend (see above). CacheFirst because the
        // emitted file is content-hashed and therefore immutable: once cached
        // it never needs revalidation, and a transformers.js upgrade changes
        // the hash → a new URL → a natural cache miss + refetch. This is the
        // one rule that makes the app genuinely offline-capable after the
        // first online model load. `sameOrigin` is required in addition to
        // the `.wasm` suffix: the SW must never cache a cross-origin wasm —
        // defense-in-depth against any future third-party fetch slipping
        // through (see plan 006 F1/F3).
        urlPattern: ({ url, sameOrigin }) => sameOrigin && url.pathname.endsWith(".wasm"),
        handler: "CacheFirst",
        options: {
          cacheName: "onnx-runtime-wasm",
          expiration: { maxEntries: 4 },
          cacheableResponse: { statuses: [0, 200] },
        },
      },
    ],
  },
};

// Mirrors public/_headers (F4) so `npm run dev`/`vite preview` behave like
// prod. HSTS is deliberately absent: it is meaningless over plain http.
//
// COOP/COEP (KTD4, revised) are included here too, on purpose: they are
// exactly the kind of header this mirror exists to catch drift on — see this
// file's own history, both prior production-only bugs (the CSP-on-workers one
// documented on `PREVIEW_HEADERS` below) were headers present in prod but
// silently absent locally. `credentialless` costs nothing locally: a plain
// `npm run dev`/`vite preview` origin has no cross-origin embeds to break.
export const DEV_PARITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), geolocation=(), microphone=(self)",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "credentialless",
};

/**
 * `vite preview` additionally serves the REAL CSP header — the same string
 * `public/_headers` ships.
 *
 * This used to be skipped, with the reasoning that `index.html`'s `<meta>` CSP
 * covers local pages and "dev workers staying CSP-free is fine locally". That
 * reasoning was wrong, and it cost two production-only failures: a Worker
 * takes its CSP from the HTTP headers of its OWN script response and never
 * from the page's meta tag, so every local run exercised a CSP-free worker
 * while production ran a locked-down one. Both bugs — transformers.js falling
 * back to a jsdelivr fetch, and ORT dynamic-importing its glue from a `blob:`
 * URL — lived exactly in that blind spot and were invisible until deploy.
 *
 * `preview` serves the production bundle, so the production CSP belongs on it.
 *
 * **The dev server keeps no CSP, on purpose.** Vite's HMR client needs inline
 * script, `eval` and a websocket back to the dev server; a production-grade
 * CSP would break `npm run dev` outright. `preview` is the honest rehearsal
 * stage — run it before shipping.
 */
export const PREVIEW_HEADERS = {
  ...DEV_PARITY_HEADERS,
  "Content-Security-Policy": CSP_HEADER_STRING,
};

/**
 * Cloudflare Pages rejects **any single file** larger than this — the whole
 * deploy fails, not just that asset (KTD12). Documented as 25 MiB.
 */
export const CLOUDFLARE_PAGES_MAX_FILE_BYTES = 25 * 1024 * 1024;

/** Matches the ONNX Runtime WASM binaries Vite emits under `assets/`. */
const ORT_WASM_PATTERN = /(^|\/)ort-wasm-simd-threaded[.\-\w]*\.wasm$/;

export interface BuiltFile {
  /** Path relative to the output directory, POSIX separators. */
  path: string;
  bytes: number;
}

export interface BuildOutputReport {
  /** Human-readable failures; empty means the output is publishable. */
  problems: string[];
  largest: BuiltFile | null;
}

/**
 * The publishability check, kept pure so it is testable without running a
 * build (same discipline as `pwaOptions` above).
 *
 * Two things it refuses to let out the door, both learned the expensive way:
 *
 *  1. **A file over Cloudflare's per-file limit.** Without this the first
 *     symptom is a rejected deploy with Cloudflare's own wording, after a
 *     push — the guard moves that failure into the local build, where the
 *     offending file and its size are named.
 *
 *  2. **More or fewer than exactly one ORT WASM binary.** Not a size check:
 *     the app once shipped TWO complete onnxruntime-web runtimes because the
 *     diarization worker imported the bare `onnxruntime-web` entry while
 *     transformers.js imports `onnxruntime-web/webgpu`. That emitted a second,
 *     26.1 MB binary nothing ever fetched, and split ORT's `env` singleton in
 *     two so the WASM-path pin only reached half of it. Each binary on its own
 *     is UNDER the size limit, so rule 1 cannot see this — hence a separate
 *     count. Zero is a regression too: no binary means no ORT, i.e. no
 *     transcription and a broken first offline reload.
 */
export function checkBuildOutput(files: readonly BuiltFile[]): BuildOutputReport {
  const problems: string[] = [];

  for (const file of files) {
    if (file.bytes > CLOUDFLARE_PAGES_MAX_FILE_BYTES) {
      const over = file.bytes - CLOUDFLARE_PAGES_MAX_FILE_BYTES;
      problems.push(
        `${file.path} is ${file.bytes.toLocaleString("en-US")} B — ` +
          `${over.toLocaleString("en-US")} B over Cloudflare Pages' ` +
          `${CLOUDFLARE_PAGES_MAX_FILE_BYTES.toLocaleString("en-US")} B per-file limit. ` +
          `Pages would reject the whole deploy.`,
      );
    }
  }

  const ortWasm = files.filter((f) => ORT_WASM_PATTERN.test(f.path));
  if (ortWasm.length !== 1) {
    problems.push(
      ortWasm.length === 0
        ? "no ort-wasm-simd-threaded*.wasm in the output — ONNX Runtime cannot start, " +
            "so transcription and the first offline reload are both broken."
        : `${ortWasm.length} ORT WASM binaries in the output (${ortWasm
            .map((f) => f.path)
            .join(", ")}) — expected exactly 1. Two runtimes means two \`env\` ` +
            "singletons: the wasmPaths pin reaches only one of them, and the other " +
            "falls back to its jsdelivr default, which the CSP blocks in production. " +
            "Import `onnxruntime-web/webgpu` everywhere, never the bare entry.",
    );
  }

  const largest = files.reduce<BuiltFile | null>(
    (max, f) => (max === null || f.bytes > max.bytes ? f : max),
    null,
  );

  return { problems, largest };
}

/** A script shipped as a `data:` URL; matches what Vite writes when it inlines a `.js` asset. */
const INLINED_SCRIPT_PATTERN = /data:(?:text|application)\/javascript[;,]/;

/**
 * Vite inlines assets under 4 KiB as `data:` URLs. For a script that is fatal: the production CSP
 * allows `script-src 'self' blob:`, no `data:` (ADR-0011), so an inlined AudioWorklet module fails
 * `addModule` and no recording can start. The dev server always serves the file, so only
 * `vite preview` and production see it. Returning `false` keeps every `.js` asset a file;
 * `undefined` leaves all other assets to Vite's default limit.
 */
export function keepScriptAssetsAsFiles(filePath: string): false | undefined {
  return /\.[cm]?js$/.test(filePath) ? false : undefined;
}

/** The backstop for `keepScriptAssetsAsFiles`: an emitted chunk must not carry a script as a `data:` URL. */
export function checkNoInlinedScripts(chunks: readonly ScannedFile[]): string[] {
  return chunks
    .filter((chunk) => INLINED_SCRIPT_PATTERN.test(chunk.text))
    .map(
      (chunk) =>
        `${chunk.path} carries a script as a data: URL — the production CSP blocks it ` +
        "(script-src has no data:), so it never runs. Keep the asset a file (keepScriptAssetsAsFiles).",
    );
}

/**
 * A string that only the reader's own code contains, used to find which emitted
 * chunk it landed in. A thrown-error message rather than an identifier:
 * minification mangles names but keeps string literals.
 */
const READER_CODE_MARKER = "planeIndex out of range";

/**
 * Recursively walks `dir`, turning each file whose name passes `match` into
 * one result via `toResult`. The one recursive walk `collectTextFiles`,
 * `collectBinaries` and `collectFiles` below all used to duplicate on their
 * own — same directory-entry recursion, same POSIX-relative-path handling —
 * differing only in which files they kept and what they turned each one
 * into. Parameterizing both of those instead of the walk itself is what lets
 * all three keep their exact previous behaviour as thin one-liners.
 */
function walk<T>(
  dir: string,
  root: string,
  match: (name: string) => boolean,
  toResult: (full: string, path: string) => T,
): T[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return walk(full, root, match, toResult);
    if (!entry.isFile() || !match(entry.name)) return [];
    return [toResult(full, relative(root, full).split("\\").join("/"))];
  });
}

/** Every text file under `dir`, recursively, with POSIX-relative paths. */
function collectTextFiles(
  dir: string,
  root = dir,
  extensions = [".js", ".mjs", ".cjs"],
): ScannedFile[] {
  return walk(
    dir,
    root,
    (name) => extensions.some((ext) => name.endsWith(ext)),
    (full, path) => ({ path, text: readFileSync(full, "utf-8") }),
  );
}

/** Every `.wasm` under `dir`, recursively — R12's "no binary" half. */
function collectBinaries(dir: string, root = dir): string[] {
  return walk(
    dir,
    root,
    (name) => name.endsWith(".wasm"),
    (_full, path) => path,
  );
}

/**
 * R12's build-time enforcement (plan 011, U8): scans the reader package as
 * installed, the chunk it was bundled into, and the precache manifest that has
 * to carry that chunk. Returns problems; the guard turns them into a failed
 * build.
 */
export function checkReaderIntegrity(outDir: string, packageDir: string): string[] {
  const problems: string[] = [];

  // The ESM under `dist/modules` is what the bundler consumes; `.d.ts` files
  // are types, never run, and their prose trips every substring rule.
  const packageModules = resolve(packageDir, "dist/modules");
  problems.push(
    ...(existsSync(packageModules)
      ? checkReaderPackage(
          collectTextFiles(packageModules, packageDir, [".js", ".mjs", ".cjs"]),
          collectBinaries(packageDir),
        )
      : [
          `${READER_PACKAGE} is not installed at ${packageDir} — the R12 scan cannot confirm anything.`,
        ]),
  );

  const assetsDir = resolve(outDir, "assets");
  const chunks = existsSync(assetsDir) ? collectTextFiles(assetsDir, resolve(outDir), [".js"]) : [];
  const readerChunks = chunks.filter((chunk) => chunk.text.includes(READER_CODE_MARKER));

  if (readerChunks.length === 0) {
    problems.push(
      `No emitted chunk contains the reader (looked for ${JSON.stringify(READER_CODE_MARKER)}). ` +
        "Either the reader stopped being bundled — in which case importing a file is broken — or the marker went stale.",
    );
    return problems;
  }

  const swPath = resolve(outDir, "sw.js");
  const serviceWorker = existsSync(swPath) ? readFileSync(swPath, "utf-8") : "";
  for (const chunk of readerChunks) {
    problems.push(...checkEmittedReaderChunk(chunk.path, chunk.text));
    problems.push(...checkReaderIsPrecached(serviceWorker, chunk.path));
  }

  return problems;
}

/** Every file under `dir`, recursively, with sizes and POSIX-relative paths. */
function collectFiles(dir: string, root = dir): BuiltFile[] {
  return walk(
    dir,
    root,
    () => true,
    (full, path) => ({ path, bytes: statSync(full).size }),
  );
}

/**
 * Runs `checkBuildOutput` over the real output once the bundle is written, so
 * an unpublishable build fails here instead of at Cloudflare. Registered last
 * (and `enforce: 'post'`) so the PWA plugin's generated service worker is
 * already on disk and gets measured too.
 */
function buildOutputGuard(outDir = "dist"): Plugin {
  return {
    name: "localrec:build-output-guard",
    apply: "build",
    enforce: "post",
    closeBundle() {
      const { problems, largest } = checkBuildOutput(collectFiles(resolve(outDir)));
      // R11/R12: the reader ships as ordinary JavaScript in the precached
      // shell, with no binary and no network call. Enforced here, against the
      // artifact, so a version bump cannot quietly break the offline promise.
      problems.push(
        ...checkReaderIntegrity(resolve(outDir), resolve("node_modules", READER_PACKAGE)),
      );
      const assetsDir = resolve(outDir, "assets");
      if (existsSync(assetsDir)) {
        problems.push(...checkNoInlinedScripts(collectTextFiles(assetsDir, resolve(outDir))));
      }

      if (problems.length > 0) {
        throw new Error(
          `Build output is not publishable:\n${problems.map((p) => `  - ${p}`).join("\n")}`,
        );
      }

      if (largest) {
        const pct = ((largest.bytes / CLOUDFLARE_PAGES_MAX_FILE_BYTES) * 100).toFixed(1);
        this.info(
          `\nlargest file: ${largest.path} — ${largest.bytes.toLocaleString("en-US")} B ` +
            `(${pct} % of Cloudflare's per-file limit)`,
        );
      }
    },
  };
}

/** The subset of Cloudflare Pages' build environment KTD-E5 needs. */
export interface BuildStampEnv {
  /** Set by Cloudflare Pages, which clones shallow — wins over a local `git rev-parse` when present. */
  CF_PAGES_COMMIT_SHA?: string;
}

/**
 * The report's build stamp (plan 009b, KTD-E5): short SHA + build date, so a
 * pasted report is attributable to a build. Pure — `env`, the SHA lookup and
 * "now" are all injected, so precedence and every fallback are directly
 * testable without a real git checkout.
 *
 * `CF_PAGES_COMMIT_SHA` wins when set: Cloudflare Pages' build container
 * clones shallow, so `git rev-parse` there can see the wrong commit or none
 * at all. Otherwise `gitShortSha()` (production: `git rev-parse --short
 * HEAD`), wrapped by the caller in try/catch — a build without a `.git`
 * directory (a tarball, some CI containers) must not fail over a stamp, so a
 * thrown lookup falls back to `'unknown'`.
 *
 * The date is `YYYY-MM-DD` only, **never a full timestamp**: this stamp ends
 * up in a report that gets shared, and a full timestamp is a needlessly
 * precise data point to hand out in something pasted into a public issue.
 */
export function computeBuildStamp(
  env: BuildStampEnv,
  gitShortSha: () => string,
  now: () => Date = () => new Date(),
): string {
  let sha: string;
  if (env.CF_PAGES_COMMIT_SHA) {
    sha = env.CF_PAGES_COMMIT_SHA.slice(0, 7);
  } else {
    try {
      sha = gitShortSha();
    } catch {
      sha = "unknown";
    }
  }
  const date = now().toISOString().slice(0, 10);
  return `${sha} (${date})`;
}

/** The real `git rev-parse --short HEAD` lookup — kept apart from `computeBuildStamp` so that function stays pure and testable. */
function readGitShortSha(): string {
  return execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf-8" }).trim();
}

/**
 * `defineConfig` takes a function here (rather than a plain object) for one
 * reason: `command` — "is this `vite build`?" — is exactly what decides
 * whether `__LOCALREC_BUILD__` is defined at all. The dev server must NOT
 * define it, so `src/diagnostics/build.ts`'s `typeof`-guard falls through to
 * `'dev'` there; only `vite build` computes a real stamp.
 */
export default defineConfig(({ command }) => ({
  // Cloudflare Pages serves the app from the domain root (KTD12).
  base: "/",
  plugins: [react(), VitePWA(pwaOptions), buildOutputGuard()],
  build: { assetsInlineLimit: keepScriptAssetsAsFiles },
  server: { headers: DEV_PARITY_HEADERS },
  preview: { headers: PREVIEW_HEADERS },
  define:
    command === "build"
      ? {
          __LOCALREC_BUILD__: JSON.stringify(computeBuildStamp(process.env, readGitShortSha)),
        }
      : {},
}));
