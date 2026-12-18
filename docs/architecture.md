# Architecture

- **Status**: accepted
- **Date**: 2026-12-17

The technical layout of localRec following [arc42](https://arc42.org), kept lean and describing the system as it is today. It is a draft until the owner has read it. Domain terms (Recording, Run, Range, Seam, Gap, Problem, Speaker Timeline) are defined in `CONTEXT.md`, which is this project's glossary.

## 1. Introduction and goals

localRec is a free, open-source PWA that transcribes speech and identifies speakers entirely on-device, with Whisper Large v3 Turbo over WebGPU. One person records, imports a file or captures an online meeting, and gets a speaker-labelled transcript as files in a folder they chose. It is not a service: no account, no cloud, no analytics, no live speaker labels (speakers are a post-hoc pass).

**Quality goals**, at most three, by priority. Proposed, to be confirmed by the owner.

| Priority | Quality goal | How it shows |
| --- | --- | --- |
| 1 | Privacy: nothing leaves the device | The CSP allows only the model-hosting origins, for the one-time model download; no code path sends transcript, audio or a file name anywhere; the build scan for network-capable dependencies and the CSP drift test stay green |
| 2 | A Recording survives: a crash or a failed write loses no transcribed text | Every write failure reaches the Problem channel as `degraded` (R22), never silently; after a crash the next launch offers Recovery of the Transcript from the Session Record |
| 3 | Changeability | `just check` is green; the architecture check reports no violation; no file exceeds the shape limits without a recorded exception |

## 2. Constraints

- One user, one browser tab, one device. No server-side state, no backend, no account. Expected load is one Recording at a time, up to hours long (Ranges keep memory independent of length).
- A browser with WebGPU is required for transcription; speaker identification runs on WASM and is optional (SD-3).
- Static hosting on Cloudflare Pages (KTD12): served from the domain root, any build asset over 25 MiB fails the deploy. The roughly 1.5 GB model is never precached (KTD5).
- No new runtime dependency and no CSP change without the owner's explicit say-so (`CODING_STANDARDS.md`).
- The codebase and its documentation are English-only; German and the other four languages live in the UI strings.
- Not verifiable in CI or in the agent containers: microphone, real recording path, WebGPU, network. Such work is marked for the owner's hand test (the Reality boundary).

## 3. Context and scope

```mermaid
flowchart LR
    user([User]) -->|speaks, picks files and folder| app[localRec PWA]
    app -->|txt, srt, webm, speaker files| folder[(Chosen folder)]
    app -->|one-time model download| hf[Model host, Hugging Face]
    host[Cloudflare Pages] -->|static app shell| app
    mic([Microphone and system audio]) --> app
```

Everything else, including inference, happens inside the browser tab. The Export in the chosen folder is the source of truth; browser storage is crash-recovery scratch only.

## 4. Solution strategy

| Part | Choice | Reason or ADR |
| --- | --- | --- |
| Inference | Whisper and pyannote/WeSpeaker in two web workers | Keeps the UI responsive; WebGPU for text, WASM for speakers |
| Long inputs | A Run processes a Recording Range by Range | Peak load is tied to the Range, not the Recording |
| Speaker identification | Post-hoc pass, clustering once over the whole Recording | Speaker count is only decidable on the complete picture |
| Faults | One Problem channel; field facts in a Diagnostics Journal | [ADR-0002](adr/0002-diagnostics-journal.md) |
| Offline | Enforced by build scan and caching layer | Offline Promise |
| Isolation | COOP plus COEP `credentialless` | KTD4, explained in `CONTEXT.md` |

## 5. Building block view

Fifteen blocks, one per folder of the frontend source, except where noted. Which may import which is declared in `docs/architecture.toml`; imports inside a block are free.

| Block | Responsibility |
| --- | --- |
| app | Composition root: wires Engine, Session, Transcript store and views for one Recording (the two top-level files) |
| ui | Screens, Speaker view, Run status, copy; presentation only |
| session | One Recording's Run: Ranges, Seams, Gaps, recording coordinator, import pipeline, Problem raising |
| entry | The two web-worker entry files, one per worker; compose lower blocks, imported by none |
| engine | Main-thread facade (Comlink) over both workers |
| output | Transcript store and the writers for txt, srt, speaker transcript and audio file |
| diarization | Speaker segmentation, embedding, clustering, alignment into the Speaker Timeline |
| transcription | Whisper engine, engine contract, progress, ORT WASM paths (the model part of the worker folder) |
| audio | Capture, ring buffer, resampling, PCM Range sources |
| diagnostics | Problem vocabulary, Diagnostics Journal, copied bug report, build and location facts |
| i18n | UI strings in five languages, locale, Speaker label |
| storage | Session Records, model and shell caches, Recovery |
| runtime | Injected clock, wake lock |
| input | The audio file source for File Import |
| trust | Guards: CSP, dependency integrity, the i18n boundary, complete Problem texts |

**Layering.** Main thread: app, then ui, then session, then engine, output, audio and the leaves. Worker threads: entry, then session, diarization, transcription and storage. Leaves (audio, i18n, storage, runtime, input, transcription) import nothing; nothing imports entry, ui or app, except app importing ui.

**Known departures.** The architecture check reported 24 violations when this table was written (13 in production code, 11 in tests). The owner decided not to allow any of them: each group of violations is a ticket that removes it. No shared "domain" block exists; a type lives with its owner.

## 6. Runtime view

Not needed here; the Run, its Ranges, Seams and Gaps are explained in `CONTEXT.md`, and the code comments cover the flow across blocks.

## 7. Deployment view

Static files on Cloudflare Pages, built by the frontend build; security headers (CSP, COOP, COEP, Permissions-Policy) ship with them. The service worker precaches the app shell only. Models are fetched at runtime into the browser's Cache Storage. There are no secrets and no backups: the user's Exports are the data.

## 8. Cross-cutting concepts

- **Data model**: Recording Session, Segment, Transcript, Session Record, Speaker Timeline, Export; defined in `CONTEXT.md`.
- **Problem channel**: every run- or app-scoped fault goes through one channel with a stable `code` and a severity. Fatal ends the Run; a failing Range becomes a Gap and the Run goes on (R19); persistence failures are `degraded` and never silent (R22).
- **Diagnostics Journal**: bounded (200), in-memory, appears only in the copied report, never holds transcript text, audio or file names. See [ADR-0002](adr/0002-diagnostics-journal.md).
- **Privacy of the report**: the report is copied by the user, who decides whether to share it; it carries counts and codes, not content.
- **i18n boundary**: user-facing text comes from the i18n block; the trust block guards the boundary.
- **Worker boundary**: Comlink for calls, plus raw messages: transcription results, and `diagnostic`, which each worker posts and `Engine` and `DiarizationHost` receive and append to the Diagnostics Journal; no `console` call remains ([ADR-0002](adr/0002-diagnostics-journal.md)). Code in the session block that runs inside a worker stays DOM-free; today that is a convention, not a check.
- **Graceful degradation**: a failing optional feature, such as speaker identification, falls back to the plain transcript (SD-3).
- **Test strategy**: Vitest tests sit beside their code and count toward the architecture check. Browser APIs are wrapped behind narrow injectable interfaces and tested against fakes; WebGPU, microphone and OPFS remain hand tests (Reality boundary).

## 9. Architecture decisions

- [ADR-0001](adr/0001-recording-lifecycle.md): the recording coordinator owns an explicit lifecycle phase, and App state projects from it.
- [ADR-0002](adr/0002-diagnostics-journal.md): field faults that are not Problems go into a bounded in-memory Diagnostics Journal.
- [ADR-0003](adr/0003-persistence-and-fallback-storage.md): output goes through a `FileSink` chosen by feature detection, with a commit-window writer and an OPFS fallback.
- [ADR-0004](adr/0004-decoding-in-ranges.md): post-hoc audio is decoded in consecutive Ranges by mediabunny and WebCodecs, failing closed before the first Range.
- [ADR-0005](adr/0005-decode-diagnostics-report.md): a failed decode attaches a plain-text report that never throws and never carries a file name.
- [ADR-0006](adr/0006-speaker-clustering.md): speakers come from two-phase, duration-guarded average-linkage clustering, corrected by a stated count.
- [ADR-0007](adr/0007-audio-capture.md): live audio is captured through one bounded graph with fixed-capacity buffering.
- [ADR-0008](adr/0008-workers-engine-and-speaker-models.md): two model workers behind one Engine; speakers are segmented and embedded per range and clustered once.
- [ADR-0009](adr/0009-session-runs-and-seams.md): a Run is walked once in Ranges whose Seams are healed by a lead-in and a defer window.
- [ADR-0010](adr/0010-transcript-output-and-local-storage.md): the transcript store is bounded and append-only; Session Records persist in batched IndexedDB upserts.
- [ADR-0011](adr/0011-trust-boundaries.md): trust boundaries are enforced by tests and build scans, not by comments.
- [ADR-0012](adr/0012-device-screen-states.md): the device screen is a pure, ordered projection of engine status, session phase and the recovery offer.

Older decision codes cited in the code (`SD-`, `KTD`, `R…`) are explained in `CONTEXT.md` and will be migrated to ADRs.

## 10. Quality requirements

Not needed; the quality goals are in section 1.

## 11. Risks and technical debt

- `just check` is not yet green. Known kinds of finding: the architecture violations above, lint findings, and shape limits. The count is not measured here.
- Hotspot files: two diarization files carry a recorded exception for exceeding the line limit, and the comment share of some files is above the limit.
- Mutation testing is configured (`scripts/mutation.py`, run with `just check-mutation <base>`) but is not part of `just check` yet.
- The worker-side DOM-free rule is not enforced by any check.
- The model store is evictable: the app never requests persistent storage, so a model can vanish under storage pressure and be downloaded again.

## 12. Glossary

See `CONTEXT.md`.
