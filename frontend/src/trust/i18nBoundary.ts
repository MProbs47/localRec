// Exact allowlist, not a ban: a new import and a removed legacy import both fail (ADR-0011).
export const ALLOWED_I18N_IMPORTERS = [
  // Labels a transcript gap marker: transcript content, not UI copy.
  "src/session/postHocRun.ts",
  // Legacy UI copy still in the engine layer; named, not silently allowed.
  "src/engine/engine.ts",
] as const;

export interface ScannedI18nFile {
  path: string;
  text: string;
}

// Static and dynamic imports at any relative depth, so a file scanned one directory deeper cannot escape.
const I18N_IMPORT_PATTERN =
  /(?:from\s+(['"])\.\.(?:\/\.\.)*\/i18n(?:\/[^'"]*)?\1)|(?:import\s*\(\s*(['"])\.\.(?:\/\.\.)*\/i18n(?:\/[^'"]*)?\2\s*\))/;

export function findI18nImporters(files: readonly ScannedI18nFile[]): string[] {
  return files
    .filter((file) => I18N_IMPORT_PATTERN.test(file.text))
    .map((file) => file.path)
    .sort();
}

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
