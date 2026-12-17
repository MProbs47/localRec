/**
 * R-E3's enforcement, exercised two ways — same discipline as
 * `dependencyIntegrity.test.ts`: the pure checker against synthetic fixtures
 * covering both failure directions, then the REAL tree, so a rule that only
 * ever sees fixtures proves nothing about what the repo actually contains.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ALLOWED_I18N_IMPORTERS,
  checkI18nBoundary,
  findI18nImporters,
  type ScannedI18nFile,
} from "./i18nBoundary";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function collect(dir: string): ScannedI18nFile[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return collect(full);
    if (!entry.isFile() || !full.endsWith(".ts") || full.endsWith(".test.ts")) return [];
    return [
      { path: relative(repoRoot, full).split("\\").join("/"), text: readFileSync(full, "utf-8") },
    ];
  });
}

const realFiles = [
  ...collect(resolve(repoRoot, "src/session")),
  ...collect(resolve(repoRoot, "src/engine")),
  ...collect(resolve(repoRoot, "src/diagnostics")),
];

describe("the real tree (src/session, src/engine, src/diagnostics)", () => {
  it("found at least one file to scan — otherwise nothing below proves anything", () => {
    expect(realFiles.length).toBeGreaterThan(0);
  });

  it("imports i18n from exactly the pinned allowlist", () => {
    expect(checkI18nBoundary(realFiles)).toEqual([]);
  });

  it("the allowlist is exactly postHocRun.ts (transcript gap marker) and engine.ts (legacy UI copy)", () => {
    expect(findI18nImporters(realFiles)).toEqual([...ALLOWED_I18N_IMPORTERS].sort());
  });
});

const clean: ScannedI18nFile[] = [
  { path: "src/session/postHocRun.ts", text: "import { t } from '../i18n';" },
  { path: "src/engine/engine.ts", text: "import { t } from '../i18n';" },
  {
    path: "src/session/problem.ts",
    text: "import type { AudioDecodeErrorCode } from '../diarization/audioDecode';",
  },
];

describe("checkI18nBoundary", () => {
  it("passes the allowlisted pair and nothing else", () => {
    expect(checkI18nBoundary(clean)).toEqual([]);
  });

  it("fails when a NEW file starts importing i18n", () => {
    const withNewImport: ScannedI18nFile[] = [
      ...clean,
      { path: "src/session/rangeWindowing.ts", text: "import { t } from '../i18n';" },
    ];
    const problems = checkI18nBoundary(withNewImport);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("rangeWindowing.ts");
  });

  it("fails when an ALLOWLISTED file stops importing i18n, so the list cannot rot", () => {
    const withoutEngine = clean.filter((f) => f.path !== "src/engine/engine.ts");
    const problems = checkI18nBoundary(withoutEngine);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("engine.ts");
  });

  it("matches both single- and double-quoted import specifiers", () => {
    const doubleQuoted: ScannedI18nFile[] = [
      { path: "src/session/postHocRun.ts", text: 'import { t } from "../i18n";' },
      { path: "src/engine/engine.ts", text: "import { t } from '../i18n';" },
    ];
    expect(checkI18nBoundary(doubleQuoted)).toEqual([]);
  });
});

describe("checkI18nBoundary", () => {
  it("matches a deeper i18n import specifier (../i18n/strings.en, not just the bare module)", () => {
    const deepImport: ScannedI18nFile[] = [
      ...clean,
      { path: "src/session/importPipeline.ts", text: "import { en } from '../i18n/strings.en';" },
    ];
    const problems = checkI18nBoundary(deepImport);
    expect(problems.some((p) => p.includes("importPipeline.ts"))).toBe(true);
  });

  // NB-2 (code review fix round): the pattern used to be pinned to exactly
  // one `../` — a file one directory deeper (`src/session/foo/bar.ts`)
  // reaching for i18n as `../../i18n` would have escaped the guard entirely.
  it("matches a deeper relative depth (../../i18n, not just one level up)", () => {
    const nestedImport: ScannedI18nFile[] = [
      ...clean,
      { path: "src/session/nested/deep.ts", text: "import { t } from '../../i18n';" },
    ];
    const problems = checkI18nBoundary(nestedImport);
    expect(problems.some((p) => p.includes("nested/deep.ts"))).toBe(true);
  });

  it("matches a dynamic import('../i18n') form, not just a static import", () => {
    const dynamicImport: ScannedI18nFile[] = [
      ...clean,
      { path: "src/session/lazy.ts", text: "const { t } = await import('../i18n');" },
    ];
    const problems = checkI18nBoundary(dynamicImport);
    expect(problems.some((p) => p.includes("lazy.ts"))).toBe(true);
  });

  it("matches a dynamic import at a deeper relative depth too", () => {
    const dynamicDeep: ScannedI18nFile[] = [
      ...clean,
      {
        path: "src/session/nested/lazy.ts",
        text: 'const mod = await import("../../i18n/strings.en");',
      },
    ];
    const problems = checkI18nBoundary(dynamicDeep);
    expect(problems.some((p) => p.includes("nested/lazy.ts"))).toBe(true);
  });
});
