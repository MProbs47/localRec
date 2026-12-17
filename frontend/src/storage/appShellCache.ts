/**
 * The "and really new" half of `App.tsx`'s «Löschen & neu laden» ("clear &
 * reload") engraving: drops the PWA's cached app shell and the service
 * worker holding it, so the reload right after fetches the current build
 * from the network. Only the app shell goes — the Whisper/pyannote/WeSpeaker
 * models and the ONNX-Runtime WASM backend stay, listed in
 * `KEPT_CACHE_NAMES` (KTD5: nothing this app has ever cached should be one
 * click from a re-download). The service worker is unregistered, not just
 * the caches emptied — an active worker keeps its precache manifest in
 * memory and would keep answering for entries that no longer exist. Every
 * step is best-effort and independently guarded, so this never throws.
 */
import { ORT_MODEL_CACHE_NAME } from "./ortModelCache";

/**
 * Cache Storage entries that survive the wipe, by name: `onnx-runtime-wasm`
 * (must stay byte-identical to `vite.config.ts`'s `runtimeCaching`
 * `cacheName`, asserted by `vite.config.test.ts`), `transformers-cache`
 * (transformers.js' own store — Whisper + pyannote segmentation), and
 * `ort-model-cache` (the WeSpeaker embedder; constant owned by
 * `ortModelCache.ts`). None is stale-able — every entry is content-hashed or
 * an immutable model revision, so keeping them can never serve an old build.
 */
export const KEPT_CACHE_NAMES: readonly string[] = [
  "onnx-runtime-wasm",
  "transformers-cache",
  ORT_MODEL_CACHE_NAME,
];

/** The slice of `CacheStorage` this module needs — list the caches, delete some of them. */
export interface CacheStorageLike {
  keys(): Promise<string[]>;
  delete(cacheName: string): Promise<boolean>;
}

/** The slice of `ServiceWorkerContainer` this module needs. */
export interface ServiceWorkerContainerLike {
  getRegistrations(): Promise<{ unregister(): Promise<boolean> }[]>;
}

export interface AppShellCacheDeps {
  /** Defaults to `globalThis.caches` (absent in jsdom/tests → no-op). */
  caches?: CacheStorageLike;
  /** Defaults to `globalThis.navigator.serviceWorker` (absent in jsdom/tests → no-op). */
  serviceWorker?: ServiceWorkerContainerLike;
}

interface GlobalWithCaches {
  caches?: CacheStorageLike;
  navigator?: { serviceWorker?: ServiceWorkerContainerLike };
}

function defaultDeps(): AppShellCacheDeps {
  const scope = globalThis as unknown as GlobalWithCaches;
  return { caches: scope.caches, serviceWorker: scope.navigator?.serviceWorker };
}

/**
 * Deletes every Cache Storage entry except `KEPT_CACHE_NAMES` and unregisters
 * this origin's service workers. Resolves (never rejects) in every case,
 * including browsers that have neither API — see the file header.
 */
export async function clearAppShellCache(deps: AppShellCacheDeps = {}): Promise<void> {
  const defaults = defaultDeps();
  const cacheStorage = deps.caches ?? defaults.caches;
  const serviceWorker = deps.serviceWorker ?? defaults.serviceWorker;

  if (cacheStorage) {
    try {
      const names = await cacheStorage.keys();
      await Promise.all(
        names
          .filter((name) => !KEPT_CACHE_NAMES.includes(name))
          // Per-cache guard: one undeletable cache must not strand the others.
          .map((name) => cacheStorage.delete(name).catch(() => false)),
      );
    } catch {
      // No Cache Storage, or listing refused — nothing to clear.
    }
  }

  if (serviceWorker) {
    try {
      const registrations = await serviceWorker.getRegistrations();
      await Promise.all(
        registrations.map((registration) => registration.unregister().catch(() => false)),
      );
    } catch {
      // No service worker support, or the container refused — the cache wipe
      // above still stands, and the reload happens either way.
    }
  }
}
