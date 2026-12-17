/**
 * No "automatic" option: transformers.js has no language detection and a null
 * language defaults to <|en|>, silently translating German audio to English
 * (whisperEngine.ts). The value lives in App, session-wide, not reset per recording.
 */
import { type StringKey, t } from "../i18n";
import type { TranscriptionLanguage } from "../worker/model/transcriptionLanguage";

/** Labels resolve via `t()` at render time: `main.tsx` sets the locale after its static imports ran. Names stay untranslated. */
const LANGUAGE_OPTIONS: readonly { value: TranscriptionLanguage; labelKey: StringKey }[] = [
  { value: "de", labelKey: "language.de" },
  { value: "en", labelKey: "language.en" },
  { value: "it", labelKey: "language.it" },
  { value: "fr", labelKey: "language.fr" },
  { value: "es", labelKey: "language.es" },
] as const;

export function LanguageSelect({
  value,
  onChange,
}: {
  value: TranscriptionLanguage;
  onChange: (language: TranscriptionLanguage) => void;
}) {
  return (
    <label className="language-select">
      {/* KTD14: this dropdown picks the RECORDING's language, not the UI's,
          so the two must read as different things on screen. */}
      <span className="language-select__label">{t("language.label")}</span>
      <select
        className="language-select__control"
        value={value}
        onChange={(event) => onChange(event.target.value as TranscriptionLanguage)}
      >
        {LANGUAGE_OPTIONS.map((entry) => (
          <option key={entry.value} value={entry.value}>
            {t(entry.labelKey)}
          </option>
        ))}
      </select>
    </label>
  );
}
