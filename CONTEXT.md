# localRec

A local-first PWA that captures meeting audio and turns it into a speaker-labelled transcript entirely on-device. This glossary is the ubiquitous language: the words the code, the UI, and we should all use for the same concepts.

## Principles

Code comments cite short decision codes (`SD-`, `KTD`, `R…`) from internal planning
documents that are not part of this repository. The handful that recur
across the codebase are defined here so an outside reader can resolve them without
access to those documents. One-off codes are instead spelled out in place, at
their single comment site.

These codes are numbered per planning document, not globally, so the same code
(e.g. `KTD4`) can denote something entirely different depending on which plan a
given comment traces back to — a definition below applies only where the
surrounding comment is actually discussing the topic that definition describes.

**SD-2** (speaker naming is user-correctable, not absolute truth): Speaker
labels resolve through a swappable `SpeakerNameResolver` that defaults to the
placeholder `speakerLabel` ("Sprecher N"/"Speaker N"). A user rename replaces
that default consistently everywhere the label is used — the on-screen turn
display and the exported speaker-labeled transcript never disagree — but it
never changes the underlying speaker index or the clustering result it came
from.

**SD-3** (graceful degradation): An optional feature failing must never take the
app down with it. Concretely: any diarization/speaker-detection failure (model
absent, download error, inference error) resolves to the plain transcript with no
speaker labels, instead of surfacing as an app-level error.

**KTD4** (COOP + COEP `credentialless`, not `require-corp`): The app ships
`Cross-Origin-Opener-Policy: same-origin` and
`Cross-Origin-Embedder-Policy: credentialless`. The original decision here was
to ship neither header at all — WebGPU doesn't need cross-origin isolation,
and `require-corp` was judged too risky for the one-time model download from
Hugging Face: it makes cross-origin responses conditional on CORS/CORP header
discipline across the HF/Xet redirect chain, which we don't control. (Strictly:
CORP gating applies to no-cors subresources, and the model downloads are CORS
fetches — `require-corp` would *probably* have worked. The point is that
"probably" had the app's most critical operation depending on a third party's
headers.) That held until a real-hardware measurement
showed its cost: without isolation there is no `SharedArrayBuffer`, so the
diarization worker's ONNX Runtime WASM binary can only ever run single-threaded
— a 58-minute recording took ~30 min to transcribe (WebGPU) but 58+ min just to
annotate speakers (WASM-only pyannote + WeSpeaker), at ~13 % CPU on a 14-core
machine. `credentialless` resolves the conflict: it isolates the browsing
context (SharedArrayBuffer becomes available) without requiring any CORP
header from cross-origin responses, so the HF download is unaffected.
`require-corp` remains rejected: it would buy nothing over `credentialless`
here and reintroduce the third-party-header dependency. Browser support:
Chromium and Firefox (since 119) understand `credentialless`; Safari does not
(as of writing — the Firefox claim is owner-verifiable in one console check,
see the dev-test checklist). Either way the failure mode is benign: browsers
without `credentialless` support simply get no isolation and keep today's
single-threaded WASM behaviour (SD-3 — the download-fallback path must not
break, only stay un-isolated), and the transcription hot path (WebGPU) never
needed isolation to begin with. Consequence: `SharedArrayBuffer`/`Atomics` are
now available when isolated, and `frontend/src/worker/model/ortWasmPaths.ts`'s
`resolveOrtNumThreads` uses that to size the WASM thread pool
(`ort.env.wasm.numThreads`) for the diarization worker only — the
transcription worker stays WebGPU-only and is explicitly pinned to one thread,
because ort's own default for an unset `numThreads` would otherwise have
jumped from 1 to `min(4, ceil(cores/2))` the moment isolation arrived (see the
comment at its `pinOrtWasmToLocalAssets` call site). Still owed: a real-hardware confirmation
of the first-run model download under `credentialless` and of actual thread
scaling on target hardware (both headless-unverifiable).

**KTD5** (model never precached): The ~1.5 GB Whisper model is never part of the
PWA's build-time precache (the service worker's Workbox manifest). It's fetched
at runtime into the browser's own Cache API, kept fully separate from the
app-shell asset pipeline. Every model the app has ever kept lives in Cache
Storage — Whisper and pyannote in transformers.js' own `transformers-cache`,
the WeSpeaker embedder in this app's `ort-model-cache`
(`frontend/src/storage/ortModelCache.ts`). `modelCache.ts` is only the HF-URL builder
now; the OPFS downloader it once held was never wired to a live download and
left the tree — an earlier version of this entry claimed the diarization set
used it, which cost a night of debugging in the wrong place. Two consequences
follow and are load-bearing: anything that clears Cache Storage must spare the
three names in `appShellCache.ts`'s `KEPT_CACHE_NAMES` (the ORT WASM bucket,
`transformers-cache`, `ort-model-cache`), and the store is evictable — the app
never asks for `navigator.storage.persist()`, so a model can disappear under
storage pressure.

**KTD7** (feature detection, not a user toggle): Capability differences (e.g.
whether the File System Access API is available) are resolved by probing what
the running browser actually supports at the call site, never by a user-facing
switch or setting.

**KTD12** (Cloudflare Pages constraints): Deployment-shape assumptions baked into
the build: the app is served from the domain root, any single build asset over
25 MiB fails the whole deploy (Cloudflare Pages' per-file limit), and a future
same-origin model host would live on the same Cloudflare account (R2).

**R14** (long-run backpressure): Structures on the live audio/transcript path
(ring buffer, transcript store, live block driver) use fixed capacity that never
grows over a multi-hour session — a slow consumer degrades by losing the oldest
unread data instead of letting memory grow without bound.

The `R…` numbers are not unique across planning series — the same number can
mean different things in different plans — so only the meaning the code cites
counts. The three that recur most:

**R19** (a failing Range does not end the Run; owner decision): a read or decode
failure inside ONE Range is attached to the Run as a problem and the loop goes
on with the next Range. The old R19 from an earlier plan (model lifecycle
management: deleting a model set, gating a download on free disk space,
unloading an idle model) was never shipped, as was that plan's R17 (resumable
model download); nothing in the tree implements either.

**R20** (the speaker step stays legible over a long run): while the post-hoc
speaker pass runs, the "stopped" screen shows completed Ranges of N and a
clock, never bare animated dots — tolerable at eight minutes, not at half an
hour.

**R22** (a persistence failure is never silent): a Run that keeps going while
no longer saving is the failure this exists to make impossible. Every write
failure — audio, transcript, speaker transcript — reaches the Problem channel
as `degraded`, and that problem is never displaced by something inconsequential.

## Language

### Engine

**Engine**:
The on-device model stack that turns audio into text and speakers (Whisper for transcription, pyannote + WeSpeaker for diarization). It is *absent*, *downloading*, *ready*, or *failed* — this readiness tracks the primary (transcription) stack that gates recording; the diarization stack loads on demand at annotation. Readiness is its own concern, independent of whether a recording is happening. (`class Engine` in `frontend/src/engine/` — the main-thread host over the two model workers, distinct from the per-model `WhisperEngine`/`DiarizationEngine`.)
_Avoid_: model, AI, "the whisper" (the Engine is more than one model)

### Recording

**Recording Session**:
The live, in-memory act of capturing and transcribing audio, from one start to one stop. It is the aggregate that owns the recorder, the writers, and the durable Session Record for its lifetime. Its lifecycle is *idle → recording → processing → finished* (or *failed*) — an explicit `phase`, not a scattered boolean. `SessionController` is its aggregate root and capture half: it builds and drives Live Capture and the RecordingCoordinator, holds the re-entrancy guard that serializes the start/stop/import/annotate intents it accepts, and publishes a snapshot for the UI to read. The RecordingCoordinator is the output/persistence half — the recorder, the writers, the Session Record. Engine readiness gates whether a Recording Session may start, but is a separate concern: the Engine is built by `App` and injected, not owned by the session. Only a snapshot and a Problem ever cross out to the UI; nothing is written back in.
_Avoid_: recording (also a Capture Mode), session (also the persisted Session Record)

**Live Capture**:
The live audio graph a Recording Session owns while active — the device microphone plus, in Online Meeting, the system audio, summed through one node into (a) a PCM feed for the Engine and (b) a smoothed level for the VU meter, torn down at stop. The capture half of the session, distinct from the output/persistence half the RecordingCoordinator owns. (`LiveCapture` in code.)
_Avoid_: the audio pipeline, the mic graph (informal)

**Capture Mode**:
How audio enters a Recording Session. Exactly one of Local Recording, Online Meeting, or File Import.
_Avoid_: source, type, kind

**Local Recording**:
Capture Mode using the device microphone only, transcribed live as it records. (`record` in code, "Lokale Aufnahme" in the UI.)

**Online Meeting**:
Capture Mode that mixes microphone + system audio into one stream, transcribed post-hoc from the recorded blob. (`meeting`, "Online Meeting".)
_Avoid_: meeting (ambiguous on its own)

**File Import**:
Capture Mode that ingests an existing recording from disk — an audio file or a video container
such as an exported meeting. The file is read a range at a time rather than decoded whole, so its
length does not bound what can be imported. Nothing is ever sent anywhere. (`import`, "Datei
laden".)
_Avoid_: upload (implies leaving the device — it never does)

### The run

**Recording**:
The audio material of one sitting, from its first second to its last, however it reached the device. It is the unit every output file belongs to: a new Recording's transcript, subtitles and speaker export *replace* the previous one's rather than joining them. Distinct from the Recording Session (the live act of capturing) and from Local Recording (a Capture Mode).
_Avoid_: the file, the audio (neither says what owns the exports)

**Run**:
One processing of exactly one Recording, start to finish. A Run owns its output files and its Speaker Timeline; nothing from an earlier Run may leak into a later one. At most one Run is valid at any moment — and because diarization outlives individual steps and accumulates partial state, every Run carries a token it presents at each step, so a step from a superseded Run is rejected loudly instead of being counted into the current one. Two interleaved Runs that mixed would otherwise each report a speaker count drawn from two Recordings, with nothing failing anywhere.
_Avoid_: pass (reserve that for the second, speaker-only pass *within* one Run), session (that is the live Recording Session)

**Range**:
A contiguous time slice of a Recording, and the unit decoding happens in. The Range exists so peak load is tied to its length instead of the Recording's — a four-hour Recording costs no more memory than a one-hour one. Range boundaries sit on the grid the segmentation model windows on internally; a boundary off that grid would produce a partial, padded window at every Seam. (`range` in code.)
_Avoid_: chunk, block (both already taken on the live path)

**Seam**:
Where two consecutive Ranges meet. The Seam is where a sentence can appear twice or break off, and is therefore handled explicitly: a segment reaching across the Seam is held back until the next Range settles whether it delivers that segment whole.
_Avoid_: boundary, edge (too general to search for)

**Gap**:
A Range that could not be read, recorded as a visible marker in the result. A Gap is explicitly not an abort: the Run continues, and the marker travels the same path as an ordinary Segment into transcript and subtitles — not merely into a dismissable status line.
_Avoid_: error, failure (a Gap is a recorded outcome, not an exception)

**Problem**:
A run- or app-scoped fault, reported through exactly one channel instead of an ad-hoc error object or a UI-local flag. It carries a `code` — a stable identifier such as `MODEL_LOAD_FAILED` or `IMPORT_FAILED` — and a severity: *fatal* ends the Run and takes over the screen, most others are reported as a line alongside a Run that keeps going, and a skipped speaker pass gets its own slot next to the result it concerns. A shipped code is never renamed, because it lives in bug reports and support conversations that outlive the build it was reported from. UI copy lives in the UI, keyed off the code — the module itself carries no i18n.
_Avoid_: error, exception (a Problem is a recorded outcome with a code, not a thrown value)

**Diagnostics Journal**:
A bounded, in-memory list of field facts that are not Problems — a skipped live window, a refused cache write, an escaped worker error, the speaker-pass numbers. Each entry is a code from a closed list, a short technical detail and the time since the journal was created (at app start-up); at most 200 are kept, the oldest drop first. It differs from a Problem in who sees it: a Problem is shown to the user and carries a severity, while a journal entry is shown nowhere and is only ever read in the copy-paste report. It never holds transcript text, audio, a file name or a path. Contract: `docs/specs/diagnostics-journal.md`.
_Avoid_: log, console (the point is that a user can reach it), Problem (a journal entry has no severity and no screen)

### Transcript & persistence

**Segment**:
One finalized transcript utterance, sequence-ordered (`seq`) within its session and written append-only.
_Avoid_: utterance, line, chunk

**Transcript**:
The ordered sequence of Segments produced for one Recording Session.

**Session Record**:
The durable IndexedDB marker for a Recording Session and its Segments — the unit of crash recovery. It is *active* from creation until cleanly *closed*; an `active` record found at next launch is a crash candidate. Distinct from the live Recording Session that produced it.
_Avoid_: session (reserve for the live Recording Session)

**Cache**:
Browser-side storage (OPFS behind the FileSink fallback for audio/transcript output, IndexedDB for Session Records) used only as crash-recovery scratch. Never the truth.
_Avoid_: storage, database (as if authoritative)

**Export**:
The file(s) written to the user-chosen location (`.txt` / `.srt` / `.webm`, plus speaker-labelled variants). Per the project's first principle, the Export at its chosen location **is the source of truth**; the Cache is not.
_Avoid_: output, save, download

**Recovery**:
Reconstructing a crashed Recording Session's Transcript from the Cache on the next launch, for viewing.

### Speakers

**Annotation**:
The post-hoc pass that labels a completed Transcript with speakers. It is *idle → running → done | skipped*, and runs against exactly one Recording Session — a result must never be applied to a different one.
_Avoid_: diarization (that is the underlying technique; Annotation is the run the user triggers)

**Speaker Timeline**:
Diarization output: time ranges attributed to speaker labels, aligned onto the Transcript. It is produced in two stages — segmenting and embedding run per Range, but clustering runs exactly once over the whole Recording after the last Range, because speaker count and speaking shares can only be decided on the complete picture. It is enrichment, not foundation: if it fails, that costs the speakers and not the Transcript.

**Speaking Turn**:
A merged contiguous region of the Speaker Timeline attributed to one speaker.

### Promises

**Reality boundary**:
The documented line where automated tests stop and only real hardware can answer. Node/Vitest has no WebGPU, no OPFS, no `AudioContext`, no File System Access API and no Wake Lock, so the modules touching them wrap the real API behind a narrow injectable interface, test their own logic against a fake, and name what is left to a manual milestone. Naming it is the point: an untested edge that is *declared* can be checked on the device, while one that is merely absent looks like coverage.
_Avoid_: "can't be tested" (it can — the boundary says by whom, not that it is impossible)

**Offline Promise**:
The commitment that after the first load the app works fully without a network — transcription *and* speaker identification. It is enforced rather than asserted: the build scans the produced artifact for any dependency that carries a network interface (`frontend/src/trust/dependencyIntegrity.ts`), and every model must load through the caching layer. A model loaded straight from a URL bypasses that layer and breaks the promise without anything failing at runtime.
_Avoid_: "works offline" (understates that it is enforced, not hoped for)
