/**
 * R12's enforcement, exercised two ways: the pure scanners against synthetic
 * inputs, and then the REAL installed package — because a rule that only ever
 * sees fixtures proves nothing about what ships.
 *
 * The emitted-artifact half (the reader's chunk, the precache manifest) lives
 * in the build guard rather than here: it needs a `dist/`, and a test that
 * silently skips when there is none would be worse than no test. See
 * `vite.config.ts`'s `checkReaderIntegrity`.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  checkEmittedReaderChunk,
  checkReaderIsPrecached,
  checkReaderPackage,
  FORBIDDEN_NETWORK_APIS,
  MODULES_THAT_MENTION_FETCH,
  MODULES_THAT_SPAWN_WORKERS,
  moduleName,
  READER_PACKAGE,
  type ScannedFile,
  URL_SOURCE_LITERALS,
} from "./dependencyIntegrity";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const packageRoot = resolve(repoRoot, "node_modules", READER_PACKAGE);

function collect(dir: string, root: string, match: (name: string) => boolean): ScannedFile[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return collect(full, root, match);
    if (!entry.isFile() || !match(entry.name)) return [];
    return [
      { path: relative(root, full).split("\\").join("/"), text: readFileSync(full, "utf-8") },
    ];
  });
}

const installedModules = collect(resolve(packageRoot, "dist/modules"), packageRoot, (name) =>
  /\.(js|mjs|cjs)$/.test(name),
);
const installedBinaries = collect(packageRoot, packageRoot, (name) => name.endsWith(".wasm")).map(
  (f) => f.path,
);

describe("the reader package as actually installed", () => {
  it("is installed at all — otherwise nothing below proves anything", () => {
    expect(installedModules.length).toBeGreaterThan(0);
  });

  it("satisfies R12: no binary, no network API, no unexpected fetch", () => {
    expect(checkReaderPackage(installedModules, installedBinaries)).toEqual([]);
  });

  it("ships no .wasm anywhere — the property R11 and R12 both rest on", () => {
    // A binary would be a separate asset to fetch, which is exactly the ground
    // the AC-3 decoder was declined on (KTD12).
    expect(installedBinaries).toEqual([]);
  });

  it("references none of the forbidden network APIs", () => {
    const offenders = installedModules.filter((file) =>
      FORBIDDEN_NETWORK_APIS.some((api) => file.text.includes(api)),
    );
    expect(offenders.map((f) => f.path)).toEqual([]);
  });
});

describe("the reader package as actually installed", () => {
  it("mentions `fetch` in exactly the modules recorded as benign, and no others", () => {
    const found = [
      ...new Set(
        installedModules.filter((f) => /\bfetch\b/.test(f.text)).map((f) => moduleName(f.path)),
      ),
    ].sort();
    expect(found).toEqual([...MODULES_THAT_MENTION_FETCH].sort());
  });

  it("constructs a `Worker` in exactly the modules recorded as benign, and no others", () => {
    // Regression guard for MODULES_THAT_SPAWN_WORKERS: if a future mediabunny
    // bump starts spawning a worker from a module on this app's audio read
    // path (source.js, input.js, a demuxer, …), this is what notices.
    const found = [
      ...new Set(
        installedModules
          .filter((f) => /\bnew Worker\b/.test(f.text))
          .map((f) => moduleName(f.path)),
      ),
    ].sort();
    expect(found).toEqual([...MODULES_THAT_SPAWN_WORKERS].sort());
  });

  it("still carries the exact URL_SOURCE_LITERALS strings in source.js", () => {
    // If mediabunny ever rewords these messages, checkEmittedReaderChunk's
    // tree-shaking check goes blind without any test failing to say so —
    // unless this test is here to say so first.
    const sourceModule = installedModules.find((f) => moduleName(f.path) === "source");
    expect(sourceModule).toBeDefined();
    for (const literal of URL_SOURCE_LITERALS) {
      expect(sourceModule?.text).toContain(literal);
    }
  });
});

const clean: ScannedFile[] = [{ path: "dist/modules/src/input.js", text: "export class Input {}" }];

// A package satisfying BOTH exact-set rules at once: `misc` appears in
// both MODULES_THAT_MENTION_FETCH and MODULES_THAT_SPAWN_WORKERS, so it
// gets one file whose text trips both regexes, matching how the real
// module does it (one file, two independently-benign reasons).
const fetchModuleNames = new Set<string>(MODULES_THAT_MENTION_FETCH);
const workerModuleNames = new Set<string>(MODULES_THAT_SPAWN_WORKERS);
const benignModuleNames = [...new Set([...fetchModuleNames, ...workerModuleNames])];
const withKnownFetch: ScannedFile[] = [
  ...clean,
  ...benignModuleNames.map((name) => ({
    path: `dist/modules/src/${name}.js`,
    text: [
      fetchModuleNames.has(name) ? "// fetch is mentioned here" : "",
      workerModuleNames.has(name) ? "const w = new Worker(url);" : "",
    ]
      .filter(Boolean)
      .join("\n"),
  })),
];

describe("checkReaderPackage", () => {
  it("passes a package that mentions fetch and spawns workers in exactly the recorded modules", () => {
    expect(checkReaderPackage(withKnownFetch, [])).toEqual([]);
  });

  it("fails on any shipped binary", () => {
    const problems = checkReaderPackage(withKnownFetch, ["dist/decoder.wasm"]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("decoder.wasm");
  });

  it("fails on every forbidden network API, naming the file", () => {
    for (const api of FORBIDDEN_NETWORK_APIS) {
      const problems = checkReaderPackage(
        [...withKnownFetch, { path: "dist/modules/src/new.js", text: `const x = new ${api}();` }],
        [],
      );
      expect(
        problems.some((p) => p.includes(api) && p.includes("new.js")),
        api,
      ).toBe(true);
    }
  });
});

describe("checkReaderPackage", () => {
  it("fails when a NEW module starts mentioning fetch", () => {
    const problems = checkReaderPackage(
      [...withKnownFetch, { path: "dist/modules/src/telemetry.js", text: "await fetch(url)" }],
      [],
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("telemetry");
  });

  it("catches the reference a `fetch(` search would miss", () => {
    // The real one in the URL source reads `this._options.fetchFn ?? fetch` —
    // no parenthesis follows it. A substring rule was blind to exactly this.
    const problems = checkReaderPackage(
      [
        ...withKnownFetch,
        { path: "dist/modules/src/uploader.js", text: "const f = opts.fetchFn ?? fetch;" },
      ],
      [],
    );
    expect(problems[0]).toContain("uploader");
  });

  it("fails when a recorded module STOPS mentioning fetch, so the list cannot rot", () => {
    // 'source' only mentions fetch, not workers, so removing it isolates the
    // fetch exact-set check from the worker one.
    const problems = checkReaderPackage(
      withKnownFetch.filter((f) => moduleName(f.path) !== "source"),
      [],
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("changed");
    expect(problems[0]).toContain("fetch");
  });
});

describe("checkReaderPackage", () => {
  it("fails when a NEW module starts constructing a `Worker`", () => {
    const problems = checkReaderPackage(
      [
        ...withKnownFetch,
        { path: "dist/modules/src/analytics.js", text: "const w = new Worker(u);" },
      ],
      [],
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("analytics");
  });

  it("fails when a recorded module STOPS constructing a `Worker`, so the list cannot rot", () => {
    // 'media-source' only spawns a worker, not fetch, so removing it isolates
    // the worker exact-set check from the fetch one.
    const problems = checkReaderPackage(
      withKnownFetch.filter((f) => moduleName(f.path) !== "media-source"),
      [],
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("changed");
    expect(problems[0]).toContain("Worker");
  });

  it("refuses to pass silently when the package is missing", () => {
    const problems = checkReaderPackage([], []);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("not to be installed");
  });
});

describe("checkEmittedReaderChunk", () => {
  it("passes a chunk with no forbidden API", () => {
    expect(checkEmittedReaderChunk("assets/index-abc.js", "const a=1;")).toEqual([]);
  });

  it("names the chunk and the API when one appears", () => {
    const problems = checkEmittedReaderChunk("assets/index-abc.js", "new EventSource(u)");
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("assets/index-abc.js");
    expect(problems[0]).toContain("EventSource");
  });

  it("fails on each of the newly widened forbidden APIs, naming the file", () => {
    for (const api of ["sendBeacon", "RTCPeerConnection", "RTCDataChannel"]) {
      const problems = checkEmittedReaderChunk("assets/index-abc.js", `navigator.${api}(x)`);
      expect(
        problems.some((p) => p.includes(api) && p.includes("assets/index-abc.js")),
        api,
      ).toBe(true);
    }
  });

  it("passes a chunk that legitimately fetches models and mentions `navigator.serviceWorker`", () => {
    // Mirrors src/storage/appShellCache.ts, which reads navigator.serviceWorker
    // in the very same chunk the reader lands in. `serviceWorker` is
    // deliberately NOT in FORBIDDEN_NETWORK_APIS for exactly this reason — see
    // the comment on that constant.
    const code = "fetch(modelUrl); const sw = globalThis.navigator?.serviceWorker;";
    expect(checkEmittedReaderChunk("assets/index-abc.js", code)).toEqual([]);
  });

  it("passes a chunk with no URL-source literal", () => {
    expect(checkEmittedReaderChunk("assets/index-abc.js", "const a=1;")).toEqual([]);
  });

  it("fails when the chunk contains a URL-source literal, naming the chunk", () => {
    for (const literal of URL_SOURCE_LITERALS) {
      const problems = checkEmittedReaderChunk(
        "assets/index-abc.js",
        `throw new Error(${JSON.stringify(literal)})`,
      );
      expect(
        problems.some((p) => p.includes("assets/index-abc.js") && p.includes(literal)),
        literal,
      ).toBe(true);
    }
  });
});

describe("checkReaderIsPrecached", () => {
  it("passes when the manifest lists the chunk", () => {
    expect(
      checkReaderIsPrecached('[{url:"assets/index-abc.js",revision:null}]', "assets/index-abc.js"),
    ).toEqual([]);
  });

  /**
   * The precache config works by EXCLUSION (`globIgnores` for models and WASM),
   * so nothing else states that a newly added dependency's code is in the
   * shell — which is what R11's "including on a first load" rests on.
   */
  it("fails when the chunk carrying the reader was not precached", () => {
    const problems = checkReaderIsPrecached(
      '[{url:"index.html",revision:null}]',
      "assets/index-abc.js",
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("precache");
  });
});
