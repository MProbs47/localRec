# ADR-0010: The transcript store is bounded and append-only, Session Records persist in batched IndexedDB upserts, and ORT models cache in Cache Storage

- **Status**: accepted
- **Date**: 2026-12-17

## Context and decision

What the file headers of `output/transcriptStore.ts`, `storage/sessionStore.ts`,
`storage/recovery.ts`, `storage/ortModelCache.ts` and `storage/appShellCache.ts` stated before they were shortened. ADR-0003 covers the file sinks.

- **Transcript store (R14, KTD6).** `TranscriptStore` is a `useSyncExternalStore`-shaped store outside
  React's render path, so `LiveTranscript.tsx` can append tens of thousands of segments without a state
  setter per segment. It is append-only and O(1) amortized per `append()`: the array is mutated with `push`,
  because an O(n) copy per append makes a long Recording Session O(n²). Appended segment objects are never
  reallocated or mutated, so a `React.memo` row keyed by `seq` keeps its identity. Each `append()` hands out
  a new snapshot wrapper (the change signal) around the same array.
- **Bounded display.** Once the store holds `DISPLAY_CAP + TRIM_CHUNK` segments, the oldest are dropped back
  to `DISPLAY_CAP` (40 000), so it holds up to `DISPLAY_CAP + TRIM_CHUNK - 1`. Eviction runs in batches
  (amortized O(1)) and `seq` is never reused. The plain `.txt`/`.srt` writers are complete and fed from the
  engine stream, so eviction never touches them. The speaker pass aligns against this store's snapshot, so
  past the cap the speaker export covers only the newest window. Accepted: 40 000 segments is well over 60
  hours of speech, and the complete rows also sit in the Session Record store should that ever need feeding from
  there.
- **Session Record store (R8, R16, KTD6, KTD8).** One `SessionRecord` (the Session Record) marker per Recording Session plus one `SegmentRecord`
  per finalized segment, in IndexedDB. OPFS audio persistence is separate (KTD8): losing one must not
  corrupt the other. Dedup is a storage invariant, not caller discipline (R16): the primary key is
  `[sessionId, seq]` and every write is a `put()` upsert, which is what makes `recovery.ts` idempotent
  without de-duplicating anything itself.
- **Batch policy.** Segments accumulate in memory and flush in one read-write transaction once
  `maxBatchSegments` (20), `maxBatchBytes` (8 KiB of `text.length`, a cheap size proxy) or
  `maxBatchIntervalMs` (5 s) is hit. The interval bounds how long a slow Recording Session's trickle sits unflushed;
  the other two bound the transaction count in a fast run. `flush()` advances `heartbeatAt` and
  `lastSegmentSeq`; `heartbeat()` covers stretches without segments. A crash loses the unflushed batch.
- **Crash candidates.** `closeSession()` is the only path to `status: 'closed'` and runs on a clean stop, so
  a Session Record still `active` at startup is a crash candidate. Recovery rebuilds the persisted transcript and
  closes the Session Record; it does not resume inference, because model state dies with the process.
- **Structural IndexedDB surface.** IndexedDB does not exist in Node/Vitest and the ambient DOM `IDB*`
  types are unavailable under `tsconfig.node.json`, so narrow `IDB*Like` interfaces cover exactly the
  surface used; `sessionStore.test.ts` runs against `fake-indexeddb/auto`.
- **ORT model cache.** WeSpeaker's session was built from a URL, which makes onnxruntime-web fetch the file
  itself, past transformers.js' Cache Storage layer, so speaker detection would need the network on every
  run despite the Offline Promise. `fetchOrtModelCached` hands ORT bytes instead, making the fetch and the
  caching ours. Cache Storage, not OPFS: for a ~26 MB file the recovery path is "fetch it again", so
  `modelCache.ts`'s resumable-download machinery is not worth a second storage mechanism next to the Cache
  Storage the other models use. The entry lives in its own cache (`ort-model-cache`), not in
  transformers.js' `transformers-cache`, which a third-party library may rename or prune and which would
  make ownership unanswerable. It must stay in `KEPT_CACHE_NAMES` of `appShellCache.ts`, or a wipe breaks
  the airplane-mode guarantee for speaker detection.
- **Caching never fails the load.** Every cache interaction is best-effort and falls through to a plain
  fetch; only a failed download propagates. A refused `put` is reported through the injected `warn` port
  (default no-op, the caller must inject one) because silent non-persistence would quietly break the
  offline guarantee. The warning codes let a port journal the code without the message, which holds the URL.
- **Shell wipe keeps models (KTD5).** «Neu beginnen» ("start over") drops the app shell and unregisters the service
  worker (an active worker answers from its in-memory precache manifest) but keeps the model and WASM
  caches: nothing this app has cached should be one click from a re-download.

## Rejected alternatives

- **Copying the segment array per append**: O(n²) over a long Recording Session.
- **OPFS plus resumable download for the ORT model**: a second storage mechanism for a file whose recovery is
  a refetch.
- **Storing the ORT model in `transformers-cache`**: a third party owns that cache.

## Enforced by

`sessionStore.test.ts` and `recovery.test.ts` over `fake-indexeddb`; `vite.config.test.ts` for the
`onnx-runtime-wasm` cache name. Real IndexedDB and Cache Storage quota behaviour cannot run under Node.

## Measure

None recorded in the code.
