/**
 * `@huggingface/transformers`' `onnx.js` sets `ONNX_ENV.wasm.wasmPaths` to a
 * `cdn.jsdelivr.net` URL at module import time unless already set — a
 * third-party fetch that violates "nothing leaves the device" (blocked by
 * `connect-src` in production, but would break ORT init). This module pins
 * `wasmPaths` to the Vite-bundled local copies instead. Only the
 * **asyncify** variant is pinned, which is what this Chromium-only app
 * loads.
 *
 * Also owns `resolveOrtNumThreads`: how many threads that pinned WASM
 * binary may use, kept in the same file since both configure the one ORT
 * WASM asset.
 */
// `onnxruntime-web`'s `package.json` "exports" map only publishes these two
// files at top-level subpaths (no `dist/` prefix) — a `dist/...` specifier
// 404s under Node's exports resolution (which Vite/Vitest enforce).

import ortMjsUrl from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs?url";
import ortWasmUrl from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url";

export { ortMjsUrl, ortWasmUrl };

/**
 * The exact shape this file needs to write to — narrower than ort's own
 * `Env['wasm']` type (which this module deliberately does not import; same
 * discipline as the other `*Like` DI shims in this codebase, e.g.
 * `mixStreams.ts`: a structural type keeps this file
 * Node/Vitest-testable against a plain fake object). The `wasmPaths` shape
 * mirrors onnxruntime-common's own optional/`string | URL` fields so the
 * real `env.backends.onnx.wasm` / `ort.env.wasm` singletons are structurally
 * assignable here without importing their types.
 */
export interface OrtWasmEnvLike {
  wasmPaths?: string | { mjs?: string | URL; wasm?: string | URL };
}

/**
 * Pins `wasmEnv.wasmPaths` to the local Vite-bundled asyncify assets,
 * overwriting whatever transformers.js' onnx.js already set (its jsdelivr
 * default, or anything else). Call order relative to transformers.js'
 * module-level assignment doesn't matter: `wasmPaths` is only *read* lazily
 * on first ORT session creation, so whichever value is present at that
 * point wins — as long as this call happens before the engine actually
 * creates a session, the local paths are what gets used.
 */
export function pinOrtWasmToLocalAssets(wasmEnv: OrtWasmEnvLike): void {
  wasmEnv.wasmPaths = { mjs: ortMjsUrl, wasm: ortWasmUrl };
}

/**
 * KTD4: `COEP: credentialless` makes `SharedArrayBuffer` available whenever
 * the page is cross-origin isolated, which is what lets the shipped
 * `ort-wasm-simd-threaded.asyncify` binary run WASM ops across more than one
 * thread. Without isolation, ORT silently pins itself to one thread
 * regardless of `numThreads` — the `false` branch below reflects that.
 *
 * The isolated branch is deliberately conservative: `hardwareConcurrency - 2`
 * leaves headroom for the UI thread and OS housekeeping while
 * pyannote/WeSpeaker grinds post-hoc; capped at 8 since heterogeneous
 * consumer CPUs don't scale ORT's WASM thread pool linearly past a handful
 * of threads; floored at 1 since `hardwareConcurrency` can be small or
 * absent.
 *
 * HARDWARE-MILESTONE (headless-unverifiable): the formula (`- 2`, cap `8`)
 * is a reasoned starting point, not a calibrated one — confirm actual
 * wall-clock diarization speedup on target hardware and revisit if it
 * under- or over-subscribes.
 */
export function resolveOrtNumThreads(
  crossOriginIsolated: boolean,
  hardwareConcurrency: number | undefined,
): number {
  if (!crossOriginIsolated) return 1;
  if (!hardwareConcurrency || hardwareConcurrency < 1) return 1;
  return Math.min(8, Math.max(1, hardwareConcurrency - 2));
}
