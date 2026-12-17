## Reference Source Code

Agents write better code against a library's **source** than against its README. This file says where
that source actually is for this project — so the pointer is a recipe, not a promise.

### The library that matters: read it from `node_modules`

`mediabunny` ships its full, unminified TypeScript sources in the published package. No vendoring
needed — after `npm install` in `frontend/` they are on disk at exactly the pinned version:

| Read | For |
|---|---|
| `frontend/node_modules/mediabunny/src/source.ts` | `BlobSource`, lazy reads, the 8 MiB cache default |
| `frontend/node_modules/mediabunny/src/media-sink.ts` | `AudioSampleSink.samples(start, end)` |
| `frontend/node_modules/mediabunny/src/resample.ts` | `AudioResampler` |

`mediabunny` is the TypeScript media library behind ranged audio reading. It demuxes containers
itself and decodes through the browser's WebCodecs — no WebAssembly. Read those three files rather
than the README. The version is pinned in `frontend/package.json` (`1.52.3`); `frontend/node_modules/mediabunny/package.json`
tells you what is actually installed if you need to check.

The usual caveat about `node_modules` — that it holds compiled, flattened output — does not apply
here. `src/` is the real thing.

### `repos/` — a local scratch area, usually empty

External repositories may be cloned under `repos/` as reading material. **`repos/` is not under
version control** and is frequently absent; nothing in the application depends on it, so a fresh clone
without it builds, tests, and ships exactly the same. Do not assume it is populated — check.

- Treat anything under `repos/` as read-only reference material
- Prefer examples and patterns from real source code over guesses or web search results
- Do not edit files under `repos/` unless explicitly asked
- Do not import from `repos/` — application code imports from normal package dependencies only

### Effect — read once, no longer needed

`Effect` is **not a dependency of this project** and never was. It was cloned once and read for
idiomatic module structure and API design only. Nothing in the codebase depends on that reading, and
no current work needs it.

If it is ever wanted again, this is the whole procedure — one line, at the revision it was read at:

```bash
git clone https://github.com/Effect-TS/effect.git repos/effect && \
  git -C repos/effect checkout 7c96fb7f2
```

### The habit that matters here

For any media library, read the build configuration and the source before trusting the README.
`audio-file-decoder` was vendored and then dropped during this work precisely because its README
advertised codec support its `makefile` did not enable — the missing `matroska` demuxer was the
difference between a workable plan and a broken one.
