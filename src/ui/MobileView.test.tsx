// @vitest-environment jsdom
/**
 * What this view must guarantee is less than one would think — but that one
 * thing is binding: it has NO interaction (owner decision 2026-07-26). No
 * button, no menu, no way into a recording. That is exactly why there is a
 * test here: the property would quietly disappear with the next "just one
 * quick link", and a `<button>` on this page means a phone ends up inside
 * `App`.
 *
 * Also checked: the wordmark and subtitles really are the REUSED ones
 * (`header.subtitle*`) and not a second copy that can drift apart — and,
 * conversely, that the info dialog's three sentences are NOT here. Those are
 * written from inside the running app and are untrue on this page.
 *
 * NOT checked: geometry and legibility — those live in `mobile.css`, and jsdom
 * computes no layout (the same boundary `RecordButton.test.tsx` names). That
 * part is signed off on the device.
 *
 * `stubMatchMedia(true)` (reduced motion on) as in `DemoLoop.test.tsx`: it
 * makes the typing loop render its full text without timers.
 */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MobileView } from './MobileView';
import { de } from '../i18n/strings.de';
import { setLocale } from '../i18n/locale';

function stubMatchMedia(matches: boolean) {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => true,
    }),
  });
}

beforeEach(() => {
  stubMatchMedia(true); // reduced motion on — full demo text, no timer
  setLocale('de');
});

afterEach(cleanup);

describe('MobileView', () => {
  it('offers not a single interaction — no button, no link, no input field', () => {
    const { container } = render(<MobileView />);

    expect(container.querySelectorAll('button')).toHaveLength(0);
    expect(container.querySelectorAll('a')).toHaveLength(0);
    expect(container.querySelectorAll('input, select, textarea')).toHaveLength(0);
    // Nor anything made focusable/clickable through an attribute.
    expect(container.querySelectorAll('[tabindex], [role="button"]')).toHaveLength(0);
  });

  it('says where the tool runs', () => {
    render(<MobileView />);

    expect(screen.getByText(de['mobile.runsOnDesktopLabel'])).toBeInTheDocument();
    expect(screen.getByText(de['mobile.runsOnDesktopBody'])).toBeInTheDocument();
  });

  it('carries the device wordmark and its two subtitle lines, verbatim', () => {
    const { container } = render(<MobileView />);

    // The wordmark is set across two elements ("local" + a red "Rec"), so it
    // is checked on the heading's text content rather than via getByText.
    expect(container.querySelector('h1')?.textContent).toBe(
      `${de['header.brandLocal']}${de['header.brandRec']}`,
    );
    expect(screen.getByText(de['header.subtitleTagline'])).toBeInTheDocument();
    expect(screen.getByText(de['header.subtitleFlightMode'])).toBeInTheDocument();
  });

  it('shows its own two facts — and no sentence from the info dialog', () => {
    render(<MobileView />);

    expect(screen.getByText(de['mobile.fact1'])).toBeInTheDocument();
    expect(screen.getByText(de['mobile.fact2'])).toBeInTheDocument();

    // Owner correction (2026-07-26), and the reason this is a test: those three
    // sentences are written from inside the running app ("all of this computes
    // here, on this device", "the files in the folder you chose"). On a page
    // that records nothing and knows no folder they are untrue — and that kind
    // of reuse will look tempting again next time.
    for (const key of ['info.what1', 'info.what3', 'info.what4'] as const) {
      expect(screen.queryByText(de[key])).not.toBeInTheDocument();
    }
  });
});
