/**
 * Cache Storage loader for ONNX models handed to onnxruntime-web as bytes: with a URL, ORT fetches past
 * transformers.js' cache and speaker detection would need the network on every run. Caching must never
 * fail the load (best-effort, plain fetch); only a failed download propagates. A refused `put` goes through
 * the injected `warn` port (default no-op): silent non-persistence breaks the offline guarantee. See ADR-0010.
 */

/** Own name, not `transformers-cache`; must stay in `appShellCache.ts`'s `KEPT_CACHE_NAMES` or a wipe breaks airplane mode. */
export const ORT_MODEL_CACHE_NAME = "ort-model-cache";

export interface ModelResponseLike {
  ok: boolean;
  status: number;
  /** Call BEFORE the body is consumed: `put` and `arrayBuffer` each need their own copy. */
  clone(): ModelResponseLike;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface ModelCacheLike {
  match(key: string): Promise<ModelResponseLike | undefined>;
  put(key: string, response: ModelResponseLike): Promise<void>;
}

export interface ModelCacheStorageLike {
  open(cacheName: string): Promise<ModelCacheLike>;
}

export type ModelFetchLike = (url: string) => Promise<ModelResponseLike>;

/** Lets a port journal the code without the message, which holds the URL. */
type ModelCacheWarningCode =
  | "MODEL_CACHE_UNAVAILABLE"
  | "MODEL_CACHE_ENTRY_UNREADABLE"
  | "MODEL_CACHE_STORE_REFUSED";

type Warn = (message: string, error: unknown, code: ModelCacheWarningCode) => void;

export interface OrtModelCacheDeps {
  caches?: ModelCacheStorageLike;
  fetchImpl?: ModelFetchLike;
  warn?: Warn;
}

interface GlobalWithCaches {
  caches?: ModelCacheStorageLike;
  fetch?: ModelFetchLike;
}

// `open` can reject (private mode, locked profile): skip caching, never the model.
async function openCache(
  cacheStorage: ModelCacheStorageLike | undefined,
  url: string,
  warn: Warn,
): Promise<ModelCacheLike | undefined> {
  if (!cacheStorage) return undefined;
  try {
    return await cacheStorage.open(ORT_MODEL_CACHE_NAME);
  } catch (error) {
    warn(
      `[ortModelCache] cache unavailable, falling back to network for ${url}:`,
      error,
      "MODEL_CACHE_UNAVAILABLE",
    );
    return undefined;
  }
}

async function readCached(
  cache: ModelCacheLike | undefined,
  url: string,
  warn: Warn,
): Promise<ArrayBuffer | undefined> {
  if (!cache) return undefined;
  try {
    const hit = await cache.match(url);
    if (hit) return await hit.arrayBuffer();
  } catch (error) {
    // A corrupt entry must not strand the load: the caller re-downloads.
    warn(
      `[ortModelCache] cached entry unreadable, re-downloading ${url}:`,
      error,
      "MODEL_CACHE_ENTRY_UNREADABLE",
    );
  }
  return undefined;
}

async function storeInCache(
  cache: ModelCacheLike,
  url: string,
  response: ModelResponseLike,
  warn: Warn,
): Promise<void> {
  try {
    await cache.put(url, response);
  } catch (error) {
    // The model works this run; only the offline guarantee is lost. Must be reported, never silent.
    warn(
      `[ortModelCache] could not store ${url} — it will be downloaded again next time:`,
      error,
      "MODEL_CACHE_STORE_REFUSED",
    );
  }
}

export async function fetchOrtModelCached(
  url: string,
  deps: OrtModelCacheDeps = {},
): Promise<ArrayBuffer> {
  const scope = globalThis as unknown as GlobalWithCaches;
  const cacheStorage = deps.caches ?? scope.caches;
  const fetchImpl = deps.fetchImpl ?? scope.fetch?.bind(globalThis);
  const warn = deps.warn ?? (() => {});

  if (!fetchImpl) throw new Error("ortModelCache: no fetch available");

  const cache = await openCache(cacheStorage, url, warn);
  const cached = await readCached(cache, url, warn);
  if (cached) return cached;

  const response = await fetchImpl(url);
  if (!response.ok) throw new Error(`ortModelCache: ${url} → HTTP ${response.status}`);

  // Clone while the original is still unread: `put` and `arrayBuffer()` each consume a body.
  const forCache = cache ? response.clone() : undefined;
  const bytes = await response.arrayBuffer();

  if (cache && forCache) await storeInCache(cache, url, forCache, warn);

  return bytes;
}
