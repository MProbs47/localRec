/**
 * Cache-Storage-backed byte loader for ONNX models handed to onnxruntime-web
 * directly, without transformers.js in between. WeSpeaker's session is built
 * from a URL (`InferenceSession.create(url)`), which makes ORT fetch the
 * file itself, past transformers.js' own Cache Storage layer — so without
 * this module, speaker detection would need the network on every run despite
 * the Offline Promise. Handing ORT bytes instead of a URL makes the fetch
 * (and the caching) ours.
 *
 * Cache Storage, not OPFS: for a ~26 MB file the recovery path is "fetch it
 * again", so `modelCache.ts`'s heavier resumable-download machinery isn't
 * worth a second storage mechanism next to the Cache Storage the other
 * models already live in (see `appShellCache.ts`'s `KEPT_CACHE_NAMES`).
 *
 * A caching failure must never fail the load: every cache interaction is
 * best-effort and falls through to a plain fetch. Only a failed download
 * propagates. A refused `put` is reported through the injected warning port, not swallowed (the caller must inject one; the
 * default is a no-op) — silent non-persistence would quietly break the offline guarantee.
 */

/**
 * Cache Storage entry holding raw ONNX model bytes this app fetched itself.
 * Deliberately its own name rather than transformers.js' `transformers-cache`:
 * that cache belongs to a third-party library which is free to rename or prune
 * it, and mixing our entries in would make "who owns this" unanswerable. Must
 * stay listed in `appShellCache.ts`'s `KEPT_CACHE_NAMES` — a wipe here would
 * silently break the airplane-mode guarantee for speaker detection.
 */
export const ORT_MODEL_CACHE_NAME = "ort-model-cache";

/** The slice of `Response` this module reads. */
export interface ModelResponseLike {
  ok: boolean;
  status: number;
  /** Must be called BEFORE the body is consumed — `put` and `arrayBuffer` each need their own copy. */
  clone(): ModelResponseLike;
  arrayBuffer(): Promise<ArrayBuffer>;
}

/** The slice of `Cache` this module uses. */
export interface ModelCacheLike {
  match(key: string): Promise<ModelResponseLike | undefined>;
  put(key: string, response: ModelResponseLike): Promise<void>;
}

/** The slice of `CacheStorage` this module uses — opening one named cache. */
export interface ModelCacheStorageLike {
  open(cacheName: string): Promise<ModelCacheLike>;
}

export type ModelFetchLike = (url: string) => Promise<ModelResponseLike>;

/** The Diagnostics Journal code each warning path carries, so a port can journal the code without the message (which holds the URL). */
type ModelCacheWarningCode =
  | "MODEL_CACHE_UNAVAILABLE"
  | "MODEL_CACHE_ENTRY_UNREADABLE"
  | "MODEL_CACHE_STORE_REFUSED";

type Warn = (message: string, error: unknown, code: ModelCacheWarningCode) => void;

export interface OrtModelCacheDeps {
  /** Defaults to `globalThis.caches` (absent in Node/Vitest → plain fetch, no caching). */
  caches?: ModelCacheStorageLike;
  /** Defaults to `globalThis.fetch`. */
  fetchImpl?: ModelFetchLike;
  /** Defaults to a no-op; the diarization worker injects a port that posts the code and error to the journal. */
  warn?: Warn;
}

interface GlobalWithCaches {
  caches?: ModelCacheStorageLike;
  fetch?: ModelFetchLike;
}

/**
 * `open` can reject (private mode with storage disabled, a locked profile) —
 * that is a reason to skip caching, never a reason to skip the model.
 */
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
    // A corrupt/unreadable entry must not strand the load — the caller re-downloads.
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
    // The model works this run; only the offline guarantee is lost. Reported
    // through the injected port, which the caller must supply: silence here is the
    // exact failure this module was written for.
    warn(
      `[ortModelCache] could not store ${url} — it will be downloaded again next time:`,
      error,
      "MODEL_CACHE_STORE_REFUSED",
    );
  }
}

/**
 * Returns the model's bytes, from Cache Storage when present, otherwise from
 * the network — storing them on the way through so the next run needs no
 * network. Rejects only when the download itself fails.
 */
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

  // Clone first: `put` and `arrayBuffer()` each consume a body, and the clone
  // must be taken while the original is still unread.
  const forCache = cache ? response.clone() : undefined;
  const bytes = await response.arrayBuffer();

  if (cache && forCache) await storeInCache(cache, url, forCache, warn);

  return bytes;
}
