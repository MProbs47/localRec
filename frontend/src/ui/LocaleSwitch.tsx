/**
 * The visible UI-language switcher (KTD17): flag + a native `<select>`,
 * top-right corner of the header. A dropdown, not a cycle button — every
 * language one selection away, listed by its two-letter code.
 *
 * The flag renders as five tiny inline SVGs — no emoji (renders as plain
 * text on Windows, this app's primary target), no external asset (a second
 * network path this app's offline promise doesn't allow). Kept deliberately
 * minimal — flat stripes/fields, no crests — matching this device's visual
 * language and staying readable at the ~16px this renders at.
 *
 * `en`'s flag is England's St George's Cross, not the Union Jack: the label
 * is "English" (a language), not "United Kingdom" (a state).
 */
import { type Locale, setLocale, t } from "../i18n";
import { SUPPORTED } from "../i18n/locale";
import { writeStoredLocale } from "../i18n/localeStorage";
import { useLocale } from "../i18n/useLocale";

/**
 * One shared `viewBox` (3∶2, matching every other flag) so no case needs
 * its own scale — the numbers below were chosen to divide evenly into it
 * (30 / 3 = 10, 18 / 3 = 6, 18 / 4 = 4.5).
 */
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
