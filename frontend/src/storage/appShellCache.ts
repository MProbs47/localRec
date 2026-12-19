/**
 * «Neu beginnen» ("start over"): drops the app shell and unregisters the service worker (an active one would keep
 * answering from its in-memory precache manifest). Models and the WASM backend stay (KTD5). Every step is
 * best-effort, so this never throws.
 */
import { ORT_MODEL_CACHE_NAME } from "./ortModelCache";

/** `onnx-runtime-wasm` must match `vite.config.ts`'s `cacheName` (`vite.config.test.ts` asserts it). None can go stale: content-hashed or immutable revisions. */
export const KEPT_CACHE_NAMES: readonly string[] = [
  "onnx-runtime-wasm",
  "transformers-cache",
  ORT_MODEL_CACHE_NAME,
];

export interface CacheStorageLike {
  keys(): Promise<string[]>;
  delete(cacheName: string): Promise<boolean>;
}

export interface ServiceWorkerContainerLike {
  getRegistrations(): Promise<{ unregister(): Promise<boolean> }[]>;
}

export interface AppShellCacheDeps {
  caches?: CacheStorageLike;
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
      // The cache wipe above still stands; the reload happens either way.
    }
  }
}
