/**
 * `src/session/` speaks no i18n — a `Problem` carries a `code`, never
 * localized copy, and `t()` lives only in the UI. Checked as an EXACT
 * allowlist, not a blanket ban: a new import fails the build AND a removed
 * legacy import fails it too, forcing the list to be consciously maintained.
 * Scanned directories: `src/session/`, `src/engine/`, `src/diagnostics/`.
 */

/** Two known, named, pre-existing exceptions — see the comments on `ALLOWED_I18N_IMPORTERS` below for why each is allowed to stay. */
export const ALLOWED_I18N_IMPORTERS = [
  // `t()` here labels a TRANSCRIPT GAP MARKER (the text inserted where a range
  // failed to decode) — transcript content, not UI copy. A structural
  // pre-existing exception, not a violation to "fix" by this ticket.
  "src/session/postHocRun.ts",
  // Legacy UI copy that still lives inside the engine layer. Its own future
  // worksite (moving it out is not in scope here); left in place and named,
  // not silently allowed.
  "src/engine/engine.ts",
] as const;

/** One scanned file: a path relative to the repo root, POSIX separators, plus its text. */
export interface ScannedI18nFile {
  path: string;
  text: string;
}

/**
 * Matches a static `from '../i18n'` (or a deeper specifier like
 * `'../i18n/strings.en'` — the two real forms in this tree today) AND a
 * dynamic `import('../i18n')`. `\.\.(?:\/\.\.)*` accepts any relative depth
 * (`../i18n`, `../../i18n`, …), not just one level up — a file this guard
 * starts scanning one directory deeper tomorrow must not silently escape it
 * for having one extra `../`.
 */
const I18N_IMPORT_PATTERN =
  /(?:from\s+(['"])\.\.(?:\/\.\.)*\/i18n(?:\/[^'"]*)?\1)|(?:import\s*\(\s*(['"])\.\.(?:\/\.\.)*\/i18n(?:\/[^'"]*)?\2\s*\))/;

/** Every scanned file that imports from `../i18n`, sorted. */
export function findI18nImporters(files: readonly ScannedI18nFile[]): string[] {
  return files
    .filter((file) => I18N_IMPORT_PATTERN.test(file.text))
    .map((file) => file.path)
    .sort();
}

/**
 * Checks the found set against `ALLOWED_I18N_IMPORTERS` for exact equality —
 * both directions matter, see this file's header. Returns human-readable
 * problems; empty means the boundary holds.
 */
export function checkI18nBoundary(files: readonly ScannedI18nFile[]): string[] {
  const found = findI18nImporters(files);
  const expected = [...ALLOWED_I18N_IMPORTERS].sort();
  if (found.join(",") === expected.join(",")) return [];
  return [
    `src/session, src/engine and src/diagnostics import i18n in an unexpected set of files: expected ` +
      `[${expected.join(", ")}], found [${found.join(", ")}]. A new import means UI copy leaked into a ` +
      "layer that's supposed to speak only ProblemCode/context; a missing one means this allowlist is stale.",
  ];
}
