import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { KEPT_CACHE_NAMES } from "./src/storage/appShellCache";
import { CSP_HEADER_STRING } from "./src/trust/csp";
import resolveViteConfig, {
  type BuiltFile,
  CLOUDFLARE_PAGES_MAX_FILE_BYTES,
  checkBuildOutput,
  checkNoInlinedScripts,
  computeBuildStamp,
  DEV_PARITY_HEADERS,
  PREVIEW_HEADERS,
  pwaOptions,
} from "./vite.config";

// The config is a function of `command` now (KTD-E5: the build stamp's
// `define` must differ between `vite build` and `vite`/`vite preview`), so
// every existing assertion below resolves it for the `serve` command first —
// none of them depend on the command, only on the static shape the function
// returns for it.
const viteConfig = resolveViteConfig({ command: "serve", mode: "development" });

const repoRoot = dirname(fileURLToPath(import.meta.url));

/**
 * Parses the single `/*` block of `public/_headers` into a flat
 * `{ headerName: value }` map. Deliberately dumb (one path, one block) —
 * this repo's `_headers` file has exactly one route — mirrors
 * `csp.test.ts`'s `extractHeaderCspFromHeadersFile` in spirit: read the real
 * static file so a hand-edit that forgets to update it fails a test instead
 * of silently drifting from the `DEV_PARITY_HEADERS`/`PREVIEW_HEADERS`
 * constants this suite locks down above.
 */
function readHeadersFile(): Record<string, string> {
  const text = readFileSync(resolve(repoRoot, "public/_headers"), "utf-8");
  const map: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const match = line.match(/^\s{2}([A-Za-z-]+):\s*(.+)$/);
    if (match) map[match[1]] = match[2].trim();
  }
  return map;
}

// U4/S3 (plan 006 F3): urlPattern is now a same-origin-scoped match
// function, not a bare RegExp — find it by shape rather than by regex test.
const wasmRule = (pwaOptions.workbox?.runtimeCaching ?? []).find(
  (rule) => typeof rule.urlPattern === "function",
);
const matchWasm = wasmRule?.urlPattern as (options: { url: URL; sameOrigin: boolean }) => unknown;

// U1 test scenario 1: the build must not be able to precache the ~1.5 GB
// Whisper model (KTD5). We assert on the *config shape* rather than running
// a real `vite build` — a full build is slow, needs the whole plugin chain
// to resolve, and would only prove the same thing this test proves for free.
describe("pwaOptions (vite.config.ts)", () => {
  it("ignores model-shaped assets from the precache glob", () => {
    const globIgnores = pwaOptions.workbox?.globIgnores ?? [];

    expect(globIgnores).toEqual(expect.arrayContaining(["**/*.onnx", "**/*.onnx_data"]));
  });

  it("does not raise maximumFileSizeToCacheInBytes above the Workbox default", () => {
    // The whole point of globIgnores is that the model never reaches the
    // precache step in the first place. Raising this limit would silently
    // defeat that: it must stay unset (Workbox's built-in 2 MiB default).
    expect(pwaOptions.workbox?.maximumFileSizeToCacheInBytes).toBeUndefined();
  });

  it("does not let the plugin generate a second manifest", () => {
    // public/manifest.webmanifest is hand-authored; a plugin-generated one
    // would silently shadow it or fight over the <link rel="manifest">.
    expect(pwaOptions.manifest).toBe(false);
  });
});

describe("pwaOptions (vite.config.ts)", () => {
  // U13: the onnxruntime-web WASM backend is excluded from the precache
  // (above) but must still be reachable offline, or the first airplane-mode
  // reload can't instantiate ONNX Runtime and transcription breaks (R11/R12).
  // A CacheFirst runtimeCaching rule fills exactly that gap.
  describe("onnxruntime WASM offline caching", () => {
    it("keeps the WASM out of the precache glob (it is runtime-cached instead)", () => {
      // The two mechanisms are a pair: excluded from precache (2 MiB limit /
      // lean SW install) AND cached at runtime. Dropping either one silently
      // reintroduces the offline break or the precache-size build failure.
      expect(pwaOptions.workbox?.globIgnores).toEqual(expect.arrayContaining(["**/*.wasm"]));
    });

    it("caches the content-hashed WASM with a CacheFirst strategy", () => {
      expect(wasmRule).toBeDefined();
      expect(wasmRule?.handler).toBe("CacheFirst");
    });

    it("does not match the HF model shards (those live in transformers.js own cache, not the SW)", () => {
      expect(
        matchWasm({
          url: new URL(
            "https://huggingface.co/onnx-community/whisper-large-v3-turbo/resolve/main/onnx/decoder_model_merged_q4f16.onnx_data",
          ),
          sameOrigin: false,
        }),
      ).toBeFalsy();
    });
  });
});

describe("pwaOptions (vite.config.ts)", () => {
  describe("onnxruntime WASM offline caching", () => {
    // F3: origin-scope the SW runtime cache — the SW must never cache a
    // cross-origin wasm, even one that slipped through by URL shape alone.
    it("matches a same-origin .wasm URL", () => {
      expect(
        matchWasm({
          url: new URL("https://x.dev/assets/ort-wasm-simd-threaded.asyncify-DMmc6YqF.wasm"),
          sameOrigin: true,
        }),
      ).toBeTruthy();
    });

    it("does not match a cross-origin .wasm URL", () => {
      expect(
        matchWasm({
          url: new URL(
            "https://cdn.jsdelivr.net/npm/onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.wasm",
          ),
          sameOrigin: false,
        }),
      ).toBeFalsy();
    });

    it("does not match a same-origin non-wasm URL", () => {
      expect(
        matchWasm({
          url: new URL("https://x.dev/assets/index-DMmc6YqF.js"),
          sameOrigin: true,
        }),
      ).toBeFalsy();
    });

    // The «Löschen & neu laden» engraving wipes Cache Storage except the
    // names in `KEPT_CACHE_NAMES` (`src/storage/appShellCache.ts`). That list
    // is a plain string copy of the cacheName below — if either side is
    // renamed alone, the wipe would delete the very cache this rule fills:
    // a needless 23 MB re-download and a broken airplane-mode run until the
    // next online session. This test is the only thing tying the two files
    // together, so keep it.
    it("uses the cacheName that appShellCache.ts is told to keep", () => {
      expect(KEPT_CACHE_NAMES).toContain(wasmRule?.options?.cacheName);
    });
  });
});

// S3 (plan 006 F4): dev/preview must carry the same non-HSTS, non-CSP
// security headers as prod's public/_headers, so local testing reflects
// production behavior instead of silently diverging from it.
describe("dev/preview header parity (vite.config.ts)", () => {
  it("applies DEV_PARITY_HEADERS to the dev server", () => {
    expect(viteConfig.server?.headers).toBe(DEV_PARITY_HEADERS);
  });

  it("applies PREVIEW_HEADERS to the preview server", () => {
    expect(viteConfig.preview?.headers).toBe(PREVIEW_HEADERS);
  });

  // The regression lock for the blind spot that cost two production-only
  // failures: Workers take their CSP from their own response headers, never
  // from the page's <meta> tag, so a CSP-free preview cannot rehearse what
  // production does to a worker. `preview` must send the real thing.
  it("preview sends the production CSP as a real header, byte for byte", () => {
    expect(PREVIEW_HEADERS["Content-Security-Policy"]).toBe(CSP_HEADER_STRING);
  });

  it("preview keeps the parity headers alongside it", () => {
    expect(PREVIEW_HEADERS).toMatchObject(DEV_PARITY_HEADERS);
  });

  // Vite's HMR client needs inline script, eval and a websocket home; a
  // production CSP would break `npm run dev` outright. The rehearsal stage is
  // `preview`, not `dev`.
  it("the dev server deliberately sends no CSP", () => {
    expect(DEV_PARITY_HEADERS).not.toHaveProperty("Content-Security-Policy");
    expect(viteConfig.server?.headers).toBe(DEV_PARITY_HEADERS);
  });

  it("carries exactly the parity headers, matching public/_headers", () => {
    expect(DEV_PARITY_HEADERS).toEqual({
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Permissions-Policy": "camera=(), geolocation=(), microphone=(self)",
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "credentialless",
    });
  });
});

describe("dev/preview header parity (vite.config.ts)", () => {
  // KTD4 (revised): COOP/COEP now ship on purpose (credentialless unlocks
  // SharedArrayBuffer for the diarization worker's WASM thread pool, see
  // ortWasmPaths.ts's resolveOrtNumThreads) — but `credentialless`, not
  // `require-corp`, precisely because `require-corp` would force the HF
  // model download's cross-origin redirect chain to carry a CORP header it
  // does not send. Locking the exact policy values here is what would catch
  // a future edit sliding back to `require-corp`.
  it("uses credentialless COEP, not require-corp — require-corp would break the HF model download", () => {
    expect(DEV_PARITY_HEADERS["Cross-Origin-Embedder-Policy"]).toBe("credentialless");
    expect(DEV_PARITY_HEADERS["Cross-Origin-Opener-Policy"]).toBe("same-origin");
  });

  // Drift test (same discipline as csp.test.ts's CSP drift check): the
  // constants above are hand-kept in sync with the real, static
  // public/_headers file — nothing imports one into the other. This is the
  // guardrail that catches the moment a header is added/changed in one place
  // and not the other, for every header this suite locks down, not just CSP.
  it("DEV_PARITY_HEADERS matches what public/_headers actually ships for every non-CSP header", () => {
    const shipped = readHeadersFile();
    for (const [name, value] of Object.entries(DEV_PARITY_HEADERS)) {
      expect(shipped[name]).toBe(value);
    }
  });
});

// The publishability guard. Both rules exist because both failure modes have
// actually happened; see `checkBuildOutput`'s doc comment for the stories.
describe("checkBuildOutput (vite.config.ts)", () => {
  const ORT = "assets/ort-wasm-simd-threaded.asyncify-DMmc6YqF.wasm";
  /** A realistic, publishable output: one ORT binary, comfortably under the limit. */
  const healthy: BuiltFile[] = [
    { path: "index.html", bytes: 1792 },
    { path: "sw.js", bytes: 1430 },
    { path: ORT, bytes: 23_567_050 },
    { path: "assets/index-CMi9vQGL.js", bytes: 318_510 },
  ];

  it("passes a publishable build and names the largest file", () => {
    const { problems, largest } = checkBuildOutput(healthy);
    expect(problems).toEqual([]);
    expect(largest).toEqual({ path: ORT, bytes: 23_567_050 });
  });

  it("rejects a file over the per-file limit, naming it and the overage", () => {
    const { problems } = checkBuildOutput([
      ...healthy,
      { path: "assets/huge.wasm", bytes: CLOUDFLARE_PAGES_MAX_FILE_BYTES + 1024 },
    ]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("assets/huge.wasm");
    expect(problems[0]).toContain("1,024 B over");
  });

  it("accepts a file exactly at the limit (the limit is inclusive)", () => {
    const atLimit = [
      ...healthy,
      { path: "assets/exact.bin", bytes: CLOUDFLARE_PAGES_MAX_FILE_BYTES },
    ];
    expect(checkBuildOutput(atLimit).problems).toEqual([]);
  });

  /**
   * The regression lock for the duplicate-runtime bug. Deliberately sized so
   * BOTH binaries pass the size rule: if this ever only worked because one of
   * them was oversized, the count rule would be redundant — and the real bug
   * (a split ORT `env`, half of it still pointing at jsdelivr) would sail
   * through unnoticed.
   */
  it("rejects two ORT binaries even when both are under the size limit", () => {
    const { problems } = checkBuildOutput([
      ...healthy,
      { path: "assets/ort-wasm-simd-threaded.jsep-CCdEhX4k.wasm", bytes: 24_000_000 },
    ]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("2 ORT WASM binaries");
    expect(problems[0]).toContain("onnxruntime-web/webgpu");
  });

  it("rejects an output with no ORT binary at all", () => {
    const { problems } = checkBuildOutput(healthy.filter((f) => f.path !== ORT));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("no ort-wasm-simd-threaded");
  });

  it("is 25 MiB, matching what Cloudflare Pages enforces", () => {
    expect(CLOUDFLARE_PAGES_MAX_FILE_BYTES).toBe(26_214_400);
  });

  it("is wired into the build as a plugin (not just exported)", () => {
    // Cast past Vite's recursive `PluginOption` type (TS2589 on a deep flat):
    // structurally, one level is all this needs — `react()` and `VitePWA()`
    // each return a flat array of plugin objects.
    type MaybePlugin = { name?: string } | null | undefined | false;
    const plugins = (viteConfig.plugins ?? []) as unknown as (MaybePlugin | MaybePlugin[])[];
    const names = plugins.flat().map((p) => (p ? p.name : undefined));
    expect(names).toContain("localrec:build-output-guard");
  });
});

// KTD-E5: the report's build stamp — short SHA + date, so a pasted report is
// attributable to a build. Pure precedence/fallback logic, tested directly
// (same discipline as checkBuildOutput above); the `define` wiring itself is
// covered by the 'build vs dev define' describe block below.
describe("computeBuildStamp (vite.config.ts)", () => {
  const fixedNow = () => new Date("2026-08-11T00:00:00Z");

  it("prefers CF_PAGES_COMMIT_SHA when set, truncated to 7 characters", () => {
    expect(
      computeBuildStamp(
        { CF_PAGES_COMMIT_SHA: "a1b2c3d4e5f6" },
        () => {
          throw new Error("must not call git when CF_PAGES_COMMIT_SHA is set");
        },
        fixedNow,
      ),
    ).toBe("a1b2c3d (2026-08-11)");
  });

  it("falls back to git rev-parse when CF_PAGES_COMMIT_SHA is unset", () => {
    expect(computeBuildStamp({}, () => "deadbee", fixedNow)).toBe("deadbee (2026-08-11)");
  });

  it('falls back to "unknown" when git rev-parse throws (no .git directory)', () => {
    expect(
      computeBuildStamp(
        {},
        () => {
          throw new Error("not a git repository");
        },
        fixedNow,
      ),
    ).toBe("unknown (2026-08-11)");
  });

  it("formats the date as YYYY-MM-DD only, never a full timestamp", () => {
    const stamp = computeBuildStamp(
      {},
      () => "abc1234",
      () => new Date("2026-01-02T23:59:59Z"),
    );
    expect(stamp).toBe("abc1234 (2026-01-02)");
  });
});

// The dev server must not carry the build stamp at all (it shows 'dev' via
// `src/diagnostics/build.ts`'s typeof-guard) — only `vite build` computes one.
describe("build stamp define (vite.config.ts)", () => {
  it("does not define __LOCALREC_BUILD__ for the dev server", () => {
    const dev = resolveViteConfig({ command: "serve", mode: "development" });
    expect(dev.define ?? {}).not.toHaveProperty("__LOCALREC_BUILD__");
  });

  it("defines __LOCALREC_BUILD__ as a JSON string for the build command", () => {
    const build = resolveViteConfig({ command: "build", mode: "production" });
    expect(build.define).toHaveProperty("__LOCALREC_BUILD__");
    expect(() => JSON.parse(build.define!.__LOCALREC_BUILD__ as string)).not.toThrow();
  });
});

// The AudioWorklet regression: below Vite's 4 KiB inline limit the worklet shipped as a
// `data:text/javascript` URL, which the production CSP (`script-src 'self' blob:`) blocks,
// so a recording could not start under `vite preview` or in production (ADR-0011).
describe("script assets stay files (vite.config.ts)", () => {
  it("never inlines a JavaScript asset such as the AudioWorklet module", () => {
    const build = resolveViteConfig({ command: "build", mode: "production" });
    const limit = build.build?.assetsInlineLimit;
    expect(typeof limit).toBe("function");
    const decide = limit as (filePath: string, content: Buffer) => boolean | undefined;
    expect(decide("/app/src/audio/worklet-processor.js", Buffer.from("x"))).toBe(false);
  });

  it("leaves the inlining of non-script assets to Vite", () => {
    const build = resolveViteConfig({ command: "build", mode: "production" });
    const decide = build.build?.assetsInlineLimit as (filePath: string, content: Buffer) => unknown;
    expect(decide("/app/src/icon.svg", Buffer.from("x"))).toBeUndefined();
  });

  it("rejects an emitted chunk that carries a script as a data URL", () => {
    const problems = checkNoInlinedScripts([
      {
        path: "assets/index-abc.js",
        text: 'addModule(new URL("data:text/javascript;base64,AAA"))',
      },
    ]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("assets/index-abc.js");
  });

  it("passes chunks without a script data URL", () => {
    expect(
      checkNoInlinedScripts([{ path: "assets/index-abc.js", text: 'new URL("/assets/w.js")' }]),
    ).toEqual([]);
  });
});
