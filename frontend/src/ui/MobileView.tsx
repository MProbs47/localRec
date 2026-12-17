import { t } from "../i18n";
import { DemoLoop } from "./DemoLoop";
import "./theme.css";
import "./mobile.css";

/**
 * The phone view: a view of its own, not a media query on the device (the
 * desktop composition cannot shrink). NO interaction: no state, handler or
 * `<button>`. Language comes from `navigator.languages` alone (`main.tsx` sets
 * it before first render), so no `useLocale()`.
 */
export function MobileView() {
  return (
    <main className="mobile">
      <header className="mobile__head">
        <h1 className="mobile__wordmark">
          {t("header.brandLocal")}
          <span className="mobile__rec">{t("header.brandRec")}</span>
        </h1>
        <div className="mobile__rule" role="presentation" />
        <p className="mobile__lead">{t("header.subtitleTagline")}</p>
        <p className="mobile__lead">{t("header.subtitleFlightMode")}</p>
      </header>

      {/* Same `DemoLoop` as the desktop display. It sets its own `aria-hidden`;
          the point it makes also stands as real text in the fact list below. */}
      <div className="mobile__panel">
        <div className="mobile__screen">
          <DemoLoop />
        </div>
      </div>

      <section className="mobile__handoff">
        <p className="mobile__handoff-label">{t("mobile.runsOnDesktopLabel")}</p>
        <p className="mobile__handoff-body">{t("mobile.runsOnDesktopBody")}</p>
      </section>

      <ul className="mobile__facts">
        <li className="mobile__fact">{t("mobile.fact1")}</li>
        <li className="mobile__fact">{t("mobile.fact2")}</li>
      </ul>
    </main>
  );
}
