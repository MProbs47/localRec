/**
 * Append-only IndexedDB persistence of a session marker plus one record per finalized segment (R8, R16,
 * KTD6). OPFS audio is a separate concern (KTD8): losing one must not corrupt the other. Dedup is a
 * storage invariant (R16): primary key `[sessionId, seq]`, every write a `put()` upsert. Batching and
 * the structural `IDB*Like` surface: see ADR-0010.
 */

export interface SessionRecord {
  id: string;
  status: "active" | "closed";
  /** Last durable write (`flush()`/`heartbeat()`): the crash-freshness signal. */
  heartbeatAt: number;
  /** `-1` means none flushed yet. */
  lastSegmentSeq: number;
  createdAt: number;
}

export interface SegmentRecord {
  sessionId: string;
  /** Caller-assigned and deterministic: with `sessionId` it is the dedup key. */
  seq: number;
  text: string;
  startMs: number;
  endMs: number;
}

const DEFAULT_MAX_BATCH_SEGMENTS = 20;
/** `text.length` code units, a cheap size proxy. */
const DEFAULT_MAX_BATCH_BYTES = 8 * 1024;
const DEFAULT_MAX_BATCH_INTERVAL_MS = 5000;

const DB_VERSION = 1;
const SESSIONS_STORE = "sessions";
const SEGMENTS_STORE = "segments";

interface IDBRequestLike<T> {
  onsuccess: (() => void) | null;
  onerror: (() => void) | null;
  readonly result: T;
  readonly error: unknown;
}

interface IDBIndexNamesLike {
  contains(name: string): boolean;
}

interface IDBObjectStoreLike {
  put(value: unknown): IDBRequestLike<unknown>;
  get(key: unknown): IDBRequestLike<unknown>;
  getAll(query?: unknown): IDBRequestLike<unknown[]>;
  /** S2 (privacy hardening, F2) wipe. */
  clear(): IDBRequestLike<undefined>;
}

interface IDBTransactionLike {
  objectStore(name: string): IDBObjectStoreLike;
  oncomplete: (() => void) | null;
  onerror: (() => void) | null;
  readonly error: unknown;
}

interface IDBDatabaseLike {
  transaction(storeNames: string[], mode: "readonly" | "readwrite"): IDBTransactionLike;
  createObjectStore(name: string, options: { keyPath: string | string[] }): IDBObjectStoreLike;
  readonly objectStoreNames: IDBIndexNamesLike;
}

interface IDBOpenRequestLike extends IDBRequestLike<IDBDatabaseLike> {
  onupgradeneeded: (() => void) | null;
}

interface IDBFactoryLike {
  open(name: string, version: number): IDBOpenRequestLike;
  deleteDatabase(name: string): IDBRequestLike<unknown>;
}

interface IDBKeyRangeStaticLike {
  bound(lower: unknown, upper: unknown): unknown;
}

function getIndexedDB(): IDBFactoryLike {
  return (globalThis as unknown as { indexedDB: IDBFactoryLike }).indexedDB;
}

function getIDBKeyRange(): IDBKeyRangeStaticLike {
  return (globalThis as unknown as { IDBKeyRange: IDBKeyRangeStaticLike }).IDBKeyRange;
}

function promisifyRequest<T>(request: IDBRequestLike<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("sessionStore request failed"));
  });
}

export interface SessionStoreOptions {
  dbName?: string;
  maxBatchSegments?: number;
  maxBatchBytes?: number;
  maxBatchIntervalMs?: number;
  /** Spy for batch-rhythm tests: once per `transaction()`. */
  onTransaction?: () => void;
}

/** Tests override `dbName`: fake-indexeddb's registry is shared per process. */
const DEFAULT_DB_NAME = "meeting-recorder-sessions";

/** An earlier version stored a directory handle here; "Delete all recordings" must still remove it. */
const LEGACY_OUTPUT_HANDLE_DB_NAME = "meeting-recorder-output-handle";

export class SessionStore {
  readonly #dbName: string;
  readonly #maxBatchSegments: number;
  readonly #maxBatchBytes: number;
  readonly #maxBatchIntervalMs: number;
  readonly #onTransaction: (() => void) | undefined;

  #dbPromise: Promise<IDBDatabaseLike> | null = null;
  #pendingSegments: SegmentRecord[] = [];
  #pendingBytes = 0;
  #oldestPendingAt: number | null = null;

  constructor(options: SessionStoreOptions = {}) {
    this.#dbName = options.dbName ?? DEFAULT_DB_NAME;
    this.#maxBatchSegments = options.maxBatchSegments ?? DEFAULT_MAX_BATCH_SEGMENTS;
    this.#maxBatchBytes = options.maxBatchBytes ?? DEFAULT_MAX_BATCH_BYTES;
    this.#maxBatchIntervalMs = options.maxBatchIntervalMs ?? DEFAULT_MAX_BATCH_INTERVAL_MS;
    this.#onTransaction = options.onTransaction;
  }

  #open(): Promise<IDBDatabaseLike> {
    if (!this.#dbPromise) {
      this.#dbPromise = new Promise((resolve, reject) => {
        const request = getIndexedDB().open(this.#dbName, DB_VERSION);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(SESSIONS_STORE)) {
            db.createObjectStore(SESSIONS_STORE, { keyPath: "id" });
          }
          if (!db.objectStoreNames.contains(SEGMENTS_STORE)) {
            db.createObjectStore(SEGMENTS_STORE, { keyPath: ["sessionId", "seq"] });
          }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error("sessionStore open failed"));
      });
    }
    return this.#dbPromise;
  }

  async createSession(id: string, now: number): Promise<void> {
    await this.#putSession({
      id,
      status: "active",
      heartbeatAt: now,
      lastSegmentSeq: -1,
      createdAt: now,
    });
  }

  /** Clean stop; `recovery.ts` skips closed sessions. */
  async closeSession(id: string, now: number): Promise<void> {
    const existing = await this.getSession(id);
    if (!existing) return;
    await this.#putSession({ ...existing, status: "closed", heartbeatAt: now });
  }

  /** For stretches with no segments to flush (long silence). */
  async heartbeat(id: string, now: number): Promise<void> {
    const existing = await this.getSession(id);
    if (!existing) return;
    await this.#putSession({ ...existing, heartbeatAt: now });
  }

  async getSession(id: string): Promise<SessionRecord | undefined> {
    const db = await this.#open();
    this.#onTransaction?.();
    const tx = db.transaction([SESSIONS_STORE], "readonly");
    const request = tx.objectStore(SESSIONS_STORE).get(id) as IDBRequestLike<
      SessionRecord | undefined
    >;
    return promisifyRequest(request);
  }

  async listActiveSessions(): Promise<SessionRecord[]> {
    const all = await this.#getAllSessions();
    return all.filter((session) => session.status === "active");
  }

  // Ascending by `seq` only because the compound key `["sessionId","seq"]` sorts that way; nothing else sorts it and recovery relies on it.
  async listSegments(sessionId: string): Promise<SegmentRecord[]> {
    const db = await this.#open();
    this.#onTransaction?.();
    const tx = db.transaction([SEGMENTS_STORE], "readonly");
    const range = getIDBKeyRange().bound([sessionId, -Infinity], [sessionId, Infinity]);
    const request = tx.objectStore(SEGMENTS_STORE).getAll(range) as IDBRequestLike<SegmentRecord[]>;
    return promisifyRequest(request);
  }

  /** `now` is the caller's clock (no internal `Date.now()`). */
  appendSegment(segment: SegmentRecord, now: number): Promise<void> {
    this.#pendingSegments.push(segment);
    this.#pendingBytes += segment.text.length;
    if (this.#oldestPendingAt === null) this.#oldestPendingAt = now;

    const dueByCount = this.#pendingSegments.length >= this.#maxBatchSegments;
    const dueByBytes = this.#pendingBytes >= this.#maxBatchBytes;
    const dueByAge = now - this.#oldestPendingAt >= this.#maxBatchIntervalMs;

    if (dueByCount || dueByBytes || dueByAge) {
      return this.flush(now);
    }
    return Promise.resolve();
  }

  /** One read-write transaction over both stores; no-op when nothing is pending, safe to call speculatively. */
  async flush(now: number): Promise<void> {
    if (this.#pendingSegments.length === 0) return;
    const batch = this.#pendingSegments;
    this.#pendingSegments = [];
    this.#pendingBytes = 0;
    this.#oldestPendingAt = null;

    try {
      const maxSeqBySession = new Map<string, number>();
      for (const segment of batch) {
        const current = maxSeqBySession.get(segment.sessionId);
        if (current === undefined || segment.seq > current)
          maxSeqBySession.set(segment.sessionId, segment.seq);
      }

      const db = await this.#open();
      this.#onTransaction?.(); // exactly once per batch, regardless of batch size

      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction([SEGMENTS_STORE, SESSIONS_STORE], "readwrite");
        const segmentsStore = tx.objectStore(SEGMENTS_STORE);
        const sessionsStore = tx.objectStore(SESSIONS_STORE);

        for (const segment of batch) {
          segmentsStore.put(segment);
        }
        for (const [sessionId, maxSeq] of maxSeqBySession) {
          const getReq = sessionsStore.get(sessionId) as IDBRequestLike<SessionRecord | undefined>;
          getReq.onsuccess = () => {
            const existing = getReq.result;
            if (existing) {
              sessionsStore.put({
                ...existing,
                lastSegmentSeq: Math.max(existing.lastSegmentSeq, maxSeq),
                heartbeatAt: now,
              });
            }
          };
        }

        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error("sessionStore flush transaction failed"));
      });
    } catch (error) {
      // Re-queue AHEAD of segments appended during the await, then rethrow so the caller keeps the
      // session `active` rather than closing it with an unpersisted tail.
      this.#pendingSegments = batch.concat(this.#pendingSegments);
      this.#pendingBytes += batch.reduce((sum, s) => sum + s.text.length, 0);
      if (this.#oldestPendingAt === null) this.#oldestPendingAt = now;
      throw error;
    }
  }

  /** "Alle Aufnahmen löschen": drop the pending batch FIRST, or a racing `flush()` resurrects cleared segments. */
  async deleteAllSessions(): Promise<void> {
    this.#pendingSegments = [];
    this.#pendingBytes = 0;
    this.#oldestPendingAt = null;

    const db = await this.#open();
    this.#onTransaction?.();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([SESSIONS_STORE, SEGMENTS_STORE], "readwrite");
      tx.objectStore(SESSIONS_STORE).clear();
      tx.objectStore(SEGMENTS_STORE).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("sessionStore deleteAllSessions failed"));
    });

    await this.#deleteLegacyOutputHandleDb();
  }

  /** Best-effort: a missing or failing legacy database must never fail the wipe. */
  async #deleteLegacyOutputHandleDb(): Promise<void> {
    try {
      await new Promise<void>((resolve, reject) => {
        const request = getIndexedDB().deleteDatabase(LEGACY_OUTPUT_HANDLE_DB_NAME);
        request.onsuccess = () => resolve();
        request.onerror = () =>
          reject(request.error ?? new Error("legacy output-handle db delete failed"));
      });
    } catch {}
  }

  async #getAllSessions(): Promise<SessionRecord[]> {
    const db = await this.#open();
    this.#onTransaction?.();
    const tx = db.transaction([SESSIONS_STORE], "readonly");
    const request = tx.objectStore(SESSIONS_STORE).getAll() as IDBRequestLike<SessionRecord[]>;
    return promisifyRequest(request);
  }

  async #putSession(record: SessionRecord): Promise<void> {
    const db = await this.#open();
    this.#onTransaction?.();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([SESSIONS_STORE], "readwrite");
      tx.objectStore(SESSIONS_STORE).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("sessionStore write transaction failed"));
    });
  }
}
