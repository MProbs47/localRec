import { afterEach, describe, expect, it as vitestIt } from "vitest";
import type { StringKey } from "./index";
import { t } from "./index";
import { setLocale } from "./locale";
import { de } from "./strings.de";
import { en } from "./strings.en";
import { es } from "./strings.es";
import { fr } from "./strings.fr";
import { it } from "./strings.it";

// KTD13 (U4 approach step 5, plan R4): a deterministic stand-in for a screenshot suite. Completeness is NOT tested here: the
// `Record<StringKey, string>` type is the proof (KTD2); do not add a runtime sync test on top.

// Keys from tight rules in `src/ui/theme.css`: `.step` (exactly three single lines under the display),
// `.mode-toggle__option`, `.recovery__option`/`.annotation-action` buttons, `.panel__engraving` (nowrap, pinned to
// opposite corners, collide if long) and `demo.line*` (typewriter timing).
const LAYOUT_CRITICAL_KEYS: readonly StringKey[] = [
  // Button labels
  "record.startLabel",
  "record.stopLabel",
  "firstRun.startDownload",
  "import.pickFile",
  "common.retry",
  // `.step` labels
  "steps.transcriptionDone",
  "steps.recordingStopped",
  "steps.savedIn",
  "steps.saved",
  "steps.saving",
  "steps.saveFailed",
  "steps.speakersDetected",
  "steps.finishedSaved",
  "steps.modelLoaded",
  "steps.locationSet",
  "steps.locationChooseFolder",
  "steps.locationChooseAtStart",
  "steps.transcribingFile",
  "steps.pickAndTranscribe",
  "steps.meetingTranscribing",
  "steps.recordMeeting",
  "steps.recording",
  "steps.locationFallback",
  "steps.savedFallback",
  "mode.record",
  "mode.import",
  "mode.meeting",
  "demo.line1",
  "demo.line2",
  "demo.line3",
  "demo.line4",
  // Action buttons only; the numeric speaker-count chips wrap freely and carry no such risk.
  "stopped.retryDetection",
  "stopped.reDetect",
  "stopped.detectSpeakers",
  "setup.chooseLocation",
  "setup.chooseFolder",
  "recovery.resume",
  "recovery.discard",
  "clear.withRefresh",
  "info.buttonLabel",
];

// Measured max is 1.75 (`steps.recording`, fr); 1.8 sits just above it. If a translation trips this, shorten the
// wording first (approach step 6) and touch `theme.css` only if no shorter phrasing carries the meaning; never raise the number
// to make a specific overlong string pass.
const MAX_LENGTH_FACTOR = 1.8;

describe("length guard (KTD13) — layout-critical keys stay within reach of the German length", () => {
  // `en` is the fallback for every unsupported browser language (R2), so it is the most-served table; measured en/de max ~1.13x.
  const tables: Record<"en" | "it" | "fr" | "es", Record<StringKey, string>> = { en, it, fr, es };

  for (const key of LAYOUT_CRITICAL_KEYS) {
    vitestIt(`${key}: en/it/fr/es do not exceed ${MAX_LENGTH_FACTOR}× the German length`, () => {
      const deLength = de[key].length;
      const limit = Math.ceil(deLength * MAX_LENGTH_FACTOR);
      for (const [lang, table] of Object.entries(tables) as [string, Record<StringKey, string>][]) {
        const value = table[key];
        expect(
          value.length,
          `${key} [${lang}] is ${value.length} chars ("${value}"), over the limit of ${limit} chars ` +
            `(${MAX_LENGTH_FACTOR}× the German ${deLength}-char "${de[key]}")`,
        ).toBeLessThanOrEqual(limit);
      }
    });
  }
});

describe("no forgotten copy-paste rows — it/fr/es differ from German, nothing is empty", () => {
  // Byte-identical across all five tables on purpose: device labels/brand, plus one numeric progress format.
  const UNTRANSLATED_KEYS: ReadonlySet<StringKey> = new Set<StringKey>([
    "header.brandLocal",
    "header.brandRec",
    "device.recBadge",
    "device.status",
    "device.lineInLabel",
    "transcript.jumpToLive",
    "vu.label",
    "format.hours",
    "format.minutes",
    "language.de",
    "language.en",
    "language.it",
    "language.fr",
    "language.es",
    "firstRun.downloadProgress",
    // "Auto" sits beside bare-numeral chips; spelling it out would break the row. Never widen a UI string to satisfy this test.
    "stopped.autoChip",
  ]);

  const tables: Record<"it" | "fr" | "es", Record<StringKey, string>> = { it, fr, es };
  const allKeys = Object.keys(de) as StringKey[];

  for (const [lang, table] of Object.entries(tables) as [string, Record<StringKey, string>][]) {
    vitestIt(`${lang}: no empty values, no accidental German copy-paste`, () => {
      for (const key of allKeys) {
        const value = table[key];
        expect(value.trim().length > 0, `${key} [${lang}] is empty`).toBe(true);
        if (!UNTRANSLATED_KEYS.has(key)) {
          expect(
            value,
            `${key} [${lang}] is byte-identical to the German original — forgotten translation?`,
          ).not.toBe(de[key]);
        }
      }
    });
  }
});

describe("setLocale switches t() output (spot check)", () => {
  // `vitest.setup.ts` pins German; restore it so locale state does not leak into other files.
  afterEach(() => {
    setLocale("de");
  });

  vitestIt('setLocale("fr") renders French text; setLocale("de") restores German', () => {
    setLocale("fr");
    expect(t("record.startLabel")).toBe("Démarrer l'enregistrement");
    expect(t("common.retry")).toBe("Réessayer");
    expect(t("speaker.label", { n: 1 })).toBe("Locuteur 1");

    setLocale("de");
    expect(t("record.startLabel")).toBe("Aufnahme starten");
    expect(t("common.retry")).toBe("Erneut versuchen");
    expect(t("speaker.label", { n: 1 })).toBe("Sprecher 1");
  });
});
