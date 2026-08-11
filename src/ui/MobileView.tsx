import { t } from '../i18n';
import { DemoLoop } from './DemoLoop';
// Tokens (§2), the reset, and the typing loop's classes (`.screen__lines`,
// `.screen__cursor` with its blink keyframe and the `prefers-reduced-motion`
// rule above it) — the same source the device uses, so this stays ONE design
// system rather than two.
import './theme.css';
import './mobile.css';

/**
 * The phone view: what localRec is, for someone opening the LinkedIn post on
 * their phone.
 *
 * Why a view of its own rather than a media query on the device (owner
 * decision 2026-07-26, with a photo of the device): the desktop composition is
 * signed off and is to stay untouched. It also cannot shrink by construction —
 * head, stage and foot are absolutely anchored to the three viewport corners so
 * the display can grow during the ready→recording morph, and at 390px those
 * corners stack on top of each other. A second view is the smaller solution
 * here than rebuilding the first.
 *
 * NO interaction (owner decision, same round): no button, no menu, no language
 * picker, no way into the app. This file therefore holds no state, no handler
 * and no `<button>` — what stands here is read, not operated. Two consequences,
 * both intended:
 *   - Language comes from `navigator.languages` alone (`main.tsx` sets it
 *     before the first render), so this view needs no `useLocale()`: nothing
 *     here can change at runtime.
 *   - There is no path from the phone into a recording. Anyone who wants to try
 *     anyway needs "Desktop site" from the browser menu.
 *
 * Copy: the wordmark and the two subtitle lines are taken verbatim from the
 * device, as are the typing loop's four lines.
 *
 * The two facts and the hint are keys of their own (`mobile.*`) — and that is a
 * correction (owner, 2026-07-26). At first `info.what1/3/4` from the info
 * dialog stood here, but those are written from inside the RUNNING app ("all of
 * this computes here, on this device", "the files in the folder you chose"),
 * and on a page that records nothing and knows no folder they are simply wrong.
 * `info.what4` is therefore dropped entirely rather than reworded. The desktop
 * info dialog keeps its text unchanged: there it is correct.
 */
export function MobileView() {
  return (
    <main className="mobile">
      <header className="mobile__head">
        <h1 className="mobile__wordmark">
          {t('header.brandLocal')}
          <span className="mobile__rec">{t('header.brandRec')}</span>
        </h1>
        <div className="mobile__rule" role="presentation" />
        <p className="mobile__lead">{t('header.subtitleTagline')}</p>
        <p className="mobile__lead">{t('header.subtitleFlightMode')}</p>
      </header>

      {/* The device at work — the same `DemoLoop` that types in the desktop
          display, inside the same double bezel. `DemoLoop` sets its own
          `aria-hidden`; the point it makes also stands as real text in the fact
          list below, so nothing is lost to screen readers. */}
      <div className="mobile__panel">
        <div className="mobile__screen">
          <DemoLoop />
        </div>
      </div>

      <section className="mobile__handoff">
        <p className="mobile__handoff-label">{t('mobile.runsOnDesktopLabel')}</p>
        <p className="mobile__handoff-body">{t('mobile.runsOnDesktopBody')}</p>
      </section>

      <ul className="mobile__facts">
        <li className="mobile__fact">{t('mobile.fact1')}</li>
        <li className="mobile__fact">{t('mobile.fact2')}</li>
      </ul>
    </main>
  );
}
