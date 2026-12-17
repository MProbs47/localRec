/**
 * The UI-language switcher (KTD17): flag + native `<select>`, every language
 * one selection away by its two-letter code.
 *
 * Flags are inline SVGs: no emoji (plain text on Windows, the primary target),
 * no external asset (the offline promise allows no second network path).
 * `en` is England's St George's Cross, not the Union Jack: the label is a
 * language, not a state.
 */
import { type Locale, setLocale, t } from "../i18n";
import { SUPPORTED } from "../i18n/locale";
import { writeStoredLocale } from "../i18n/localeStorage";
import { useLocale } from "../i18n/useLocale";

/** One shared 3∶2 `viewBox`; the numbers divide evenly into it (30/3, 18/3, 18/4). */
function Flag({ locale }: { locale: Locale }) {
  const svgProps = {
    viewBox: "0 0 30 18",
    width: 20,
    height: 12,
    focusable: false,
  } as const;
  switch (locale) {
    case "de":
      return (
        <svg {...svgProps} aria-hidden="true">
          <rect width="30" height="6" fill="#000000" />
          <rect y="6" width="30" height="6" fill="#DD0000" />
          <rect y="12" width="30" height="6" fill="#FFCE00" />
        </svg>
      );
    case "en":
      return (
        <svg {...svgProps} aria-hidden="true">
          <rect width="30" height="18" fill="#FFFFFF" />
          <rect x="12" width="6" height="18" fill="#CE1124" />
          <rect y="6" width="30" height="6" fill="#CE1124" />
        </svg>
      );
    case "it":
      return (
        <svg {...svgProps} aria-hidden="true">
          <rect width="10" height="18" fill="#009246" />
          <rect x="10" width="10" height="18" fill="#FFFFFF" />
          <rect x="20" width="10" height="18" fill="#CE2B37" />
        </svg>
      );
    case "fr":
      return (
        <svg {...svgProps} aria-hidden="true">
          <rect width="10" height="18" fill="#0055A4" />
          <rect x="10" width="10" height="18" fill="#FFFFFF" />
          <rect x="20" width="10" height="18" fill="#EF4135" />
        </svg>
      );
    case "es":
      return (
        <svg {...svgProps} aria-hidden="true">
          <rect width="30" height="4.5" fill="#AA151B" />
          <rect y="4.5" width="30" height="9" fill="#F1BF00" />
          <rect y="13.5" width="30" height="4.5" fill="#AA151B" />
        </svg>
      );
  }
}

export function LocaleSwitch() {
  const locale = useLocale();
  const label = t("localeSwitch.label");

  const handleChange = (next: Locale) => {
    setLocale(next);
    writeStoredLocale(next);
  };

  return (
    <label className="locale-switch" title={label}>
      <Flag locale={locale} />
      <select
        className="locale-switch__control"
        value={locale}
        aria-label={label}
        onChange={(event) => handleChange(event.target.value as Locale)}
      >
        {/* Two-letter code, not the spelled-out language name — device
            lettering in the housing's corner. The codes are the `Locale`
            values themselves, so nothing can drift out of sync with `SUPPORTED`. */}
        {SUPPORTED.map((entry) => (
          <option key={entry} value={entry}>
            {entry.toUpperCase()}
          </option>
        ))}
      </select>
    </label>
  );
}
