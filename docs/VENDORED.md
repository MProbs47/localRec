## Vendored Repositories

External reference repositories may be checked out under `repos/` as reading material for
agents working in this codebase. **`repos/` is not under version control** — it is a local
scratch area, ignored by Git. Nothing in the application depends on it, so a fresh clone
without it builds, tests, and ships exactly the same.

- Treat vendored repositories as read-only reference material
- Prefer examples and patterns from vendored source code over guesses or web search results
- Do not edit files under `repos/` unless explicitly asked
- Do not import from `repos/` — application code imports from normal package dependencies only

To read a library's source, clone it there yourself. The two that carried this project's work,
at the revisions they were actually read at:

| Path | Upstream | Revision read |
|---|---|---|
| `repos/mediabunny/` | https://github.com/Vanilagy/mediabunny (MPL-2.0) | `eceb35080` — matches the `mediabunny@1.52.3` pin in `package.json` |
| `repos/effect/` | https://github.com/Effect-TS/effect | `7c96fb7f2` |

`mediabunny` is the TypeScript media library behind ranged audio reading. It demuxes containers
itself and decodes through the browser's WebCodecs — no WebAssembly. Read `src/source.ts`
(`BlobSource`, lazy reads, the 8 MiB cache default), `src/media-sink.ts`
(`AudioSampleSink.samples(start, end)`), and `src/resample.ts` (`AudioResampler`) rather than
the README. Effect is *not* a dependency of this project; it was read for idiomatic module
structure and API design only.

**The habit that matters here:** for any media library, read the build configuration and the
source before trusting the README. `audio-file-decoder` was vendored and then dropped during
this work precisely because its README advertised codec support its `makefile` did not enable —
the missing `matroska` demuxer was the difference between a workable plan and a broken one.
