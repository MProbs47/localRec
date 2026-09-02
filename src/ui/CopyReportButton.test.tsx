// @vitest-environment jsdom
/**
 * `CopyReportButton`'s own contract, extracted verbatim from `ErrorScreen`'s
 * clipboard posture (see that component's original tests in
 * `FirstRunScreens.test.tsx` for the coded-failure suite this mirrors): the
 * button copies `report`, confirms it, and — since a locked-down browser may
 * have no Clipboard API, or refuse the write — reveals the report in a
 * `<pre>` for hand-selection instead of ever throwing.
 */
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CopyReportButton } from './CopyReportButton';

afterEach(() => {
  cleanup();
});

const REPORT = 'localRec report\nbuild: dev\ncode: MODEL_LOAD_FAILED\nseverity: fatal';

describe('CopyReportButton', () => {
  it('shows the button and no report preview initially', () => {
    const { getByRole, container } = render(<CopyReportButton report={REPORT} />);
    expect(getByRole('button', { name: 'Copy error details' })).not.toBeNull();
    expect(container.querySelector('.copy-report__pre')).toBeNull();
  });

  it('copies the report verbatim and confirms it', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const { getByRole, findByRole } = render(<CopyReportButton report={REPORT} />);

    fireEvent.click(getByRole('button', { name: 'Copy error details' }));

    expect(writeText).toHaveBeenCalledWith(REPORT);
    expect(await findByRole('button', { name: 'Copied' })).not.toBeNull();
  });

  it('reveals the report for hand-selection when the clipboard is unavailable', async () => {
    // @ts-expect-error deleting an optional navigator member for this test
    delete navigator.clipboard;
    const { container, getByRole, findByRole } = render(<CopyReportButton report={REPORT} />);

    fireEvent.click(getByRole('button', { name: 'Copy error details' }));

    expect(await findByRole('button', { name: 'Copy failed — select below' })).not.toBeNull();
    expect(container.querySelector('.copy-report__pre')?.textContent).toBe(REPORT);
  });

  it('reveals the report when the clipboard write is rejected (insecure context, denied permission)', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: () => Promise.reject(new Error('denied')) },
      configurable: true,
    });
    const { container, getByRole, findByRole } = render(<CopyReportButton report={REPORT} />);

    fireEvent.click(getByRole('button', { name: 'Copy error details' }));

    await findByRole('button', { name: 'Copy failed — select below' });
    expect(container.querySelector('.copy-report__pre')?.textContent).toBe(REPORT);
  });
});
